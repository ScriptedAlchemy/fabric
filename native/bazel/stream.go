package main

import (
	"context"
	"io"
	"strconv"
	"strings"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/genproto/googleapis/bytestream"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	maxByteStreamBlob = 64 << 20
	byteStreamChunk   = 64 << 10
)

func byteStreamDigest(name string, upload bool) (*repb.Digest, error) {
	if upload {
		path, ok := strings.CutPrefix(name, "uploads/")
		if !ok {
			if strings.Contains(name, "/uploads/") {
				return nil, status.Error(codes.Unimplemented, "only the empty instance is supported")
			}
			return nil, status.Error(codes.InvalidArgument, "expected an upload resource name")
		}
		id, resource, ok := strings.Cut(path, "/")
		if !ok || id == "" {
			return nil, status.Error(codes.InvalidArgument, "missing upload ID or blob resource")
		}
		name = resource
	}

	if strings.HasPrefix(name, "compressed-blobs/") {
		return nil, status.Error(codes.Unimplemented, "compressed blobs are unsupported")
	}
	path, ok := strings.CutPrefix(name, "blobs/")
	if !ok {
		if !upload && (strings.Contains(name, "/blobs/") || strings.Contains(name, "/compressed-blobs/")) {
			return nil, status.Error(codes.Unimplemented, "only the empty instance is supported")
		}
		return nil, status.Error(codes.InvalidArgument, "expected a blob resource name")
	}
	hash, sizeText, ok := strings.Cut(path, "/")
	if !ok {
		return nil, status.Error(codes.InvalidArgument, "expected a blob digest and size")
	}
	if upload {
		sizeText, _, _ = strings.Cut(sizeText, "/")
	}
	size, err := strconv.ParseUint(sizeText, 10, 63)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, "invalid blob size")
	}
	digest := &repb.Digest{Hash: hash, SizeBytes: int64(size)}
	if err := checkDigest(digest); err != nil {
		return nil, err
	}
	return digest, nil
}

func (s *server) Read(request *bytestream.ReadRequest, stream bytestream.ByteStream_ReadServer) error {
	digest, err := byteStreamDigest(request.GetResourceName(), false)
	if err != nil {
		return err
	}
	offset := request.GetReadOffset()
	limit := request.GetReadLimit()
	if offset < 0 || offset > digest.GetSizeBytes() {
		return status.Error(codes.OutOfRange, "read offset is outside the blob")
	}
	if limit < 0 {
		return status.Error(codes.InvalidArgument, "read limit must be nonnegative")
	}
	data, err := s.get(digest)
	if err != nil {
		return err
	}
	data = data[offset:]
	if limit > 0 && limit < int64(len(data)) {
		data = data[:limit]
	}
	for len(data) > 0 {
		end := min(byteStreamChunk, len(data))
		if err := stream.Send(&bytestream.ReadResponse{Data: data[:end]}); err != nil {
			return err
		}
		data = data[end:]
	}
	return nil
}

func (s *server) Write(stream bytestream.ByteStream_WriteServer) error {
	request, err := stream.Recv()
	if err == io.EOF {
		return status.Error(codes.InvalidArgument, "write requires a resource name and finish_write")
	}
	if err != nil {
		return err
	}
	name := request.GetResourceName()
	digest, err := byteStreamDigest(name, true)
	if err != nil {
		return err
	}
	size := digest.GetSizeBytes()
	offset := request.GetWriteOffset()
	if offset < 0 || offset > size {
		return status.Error(codes.OutOfRange, "write offset is outside the blob")
	}
	if int64(len(request.GetData())) > size-offset {
		return status.Error(codes.InvalidArgument, "upload exceeds its declared size")
	}
	if _, err := s.get(digest); err == nil {
		return stream.SendAndClose(&bytestream.WriteResponse{CommittedSize: size})
	} else if status.Code(err) != codes.NotFound {
		return err
	}
	if offset != 0 {
		return status.Error(codes.Unimplemented, "resuming an incomplete upload is unsupported")
	}

	var data []byte
	for {
		if resource := request.GetResourceName(); resource != "" && resource != name {
			return status.Error(codes.InvalidArgument, "resource name changed during upload")
		}
		written := int64(len(data))
		if request.GetWriteOffset() != written {
			return status.Error(codes.OutOfRange, "write offset does not match bytes received")
		}
		if int64(len(request.GetData())) > size-written {
			return status.Error(codes.InvalidArgument, "upload exceeds its declared size")
		}
		data = append(data, request.GetData()...)
		if request.GetFinishWrite() {
			break
		}
		request, err = stream.Recv()
		if err == io.EOF {
			return status.Error(codes.InvalidArgument, "upload ended without finish_write")
		}
		if err != nil {
			return err
		}
	}

	if _, err := stream.Recv(); err != io.EOF {
		if err != nil {
			return err
		}
		return status.Error(codes.InvalidArgument, "upload continued after finish_write")
	}
	if int64(len(data)) != size {
		return status.Error(codes.InvalidArgument, "upload size does not match its digest")
	}
	if digestOf(data).GetHash() != digest.GetHash() {
		return status.Error(codes.InvalidArgument, "upload SHA-256 does not match its digest")
	}
	if err := stream.Context().Err(); err != nil {
		return status.FromContextError(err).Err()
	}
	if _, err := s.put(data); err != nil {
		return err
	}
	return stream.SendAndClose(&bytestream.WriteResponse{CommittedSize: size})
}

func (s *server) QueryWriteStatus(_ context.Context, request *bytestream.QueryWriteStatusRequest) (*bytestream.QueryWriteStatusResponse, error) {
	digest, err := byteStreamDigest(request.GetResourceName(), true)
	if err != nil {
		return nil, err
	}
	if _, err := s.get(digest); err != nil {
		return nil, err
	}
	return &bytestream.QueryWriteStatusResponse{CommittedSize: digest.GetSizeBytes(), Complete: true}, nil
}
