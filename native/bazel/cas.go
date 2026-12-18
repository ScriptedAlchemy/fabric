package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"strconv"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

// maxBatchTotalSize bounds the blob bytes of one batch call or GetTree page,
// leaving 1 MiB of the default 4 MiB gRPC message for framing.
const maxBatchTotalSize = 3 << 20

var emptyHash = digestOf(nil).Hash

func digestOf(data []byte) *repb.Digest {
	sum := sha256.Sum256(data)
	return &repb.Digest{Hash: hex.EncodeToString(sum[:]), SizeBytes: int64(len(data))}
}

// checkRequest serves only the empty instance and SHA-256, which an unset
// digest function means.
func checkRequest(instance string, fn repb.DigestFunction_Value) error {
	if instance != "" {
		return status.Errorf(codes.InvalidArgument, "instance %q is not served", instance)
	}
	if fn != repb.DigestFunction_UNKNOWN && fn != repb.DigestFunction_SHA256 {
		return status.Errorf(codes.InvalidArgument, "digest function %s is not supported", fn)
	}
	return nil
}

// checkDigest accepts a lowercase hex SHA-256 of 0 to maxByteStreamBlob bytes.
func checkDigest(d *repb.Digest) error {
	if d == nil {
		return status.Error(codes.InvalidArgument, "missing digest")
	}
	valid := len(d.Hash) == 2*sha256.Size
	for _, c := range d.Hash {
		valid = valid && (c >= '0' && c <= '9' || c >= 'a' && c <= 'f')
	}
	if !valid {
		return status.Errorf(codes.InvalidArgument, "digest hash %q is not a lowercase SHA-256", d.Hash)
	}
	if d.SizeBytes < 0 || d.SizeBytes > maxByteStreamBlob {
		return status.Errorf(codes.InvalidArgument, "digest size %d is outside 0 to %d", d.SizeBytes, maxByteStreamBlob)
	}
	return nil
}

// openCAS opens the blob directory, one file per SHA-256, confined beneath
// the server's state directory.
func (s *server) openCAS() (*os.Root, error) {
	state, err := os.OpenRoot(s.root)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "open state directory: %v", err)
	}
	defer state.Close()
	if err := state.MkdirAll("cas", 0o700); err != nil {
		return nil, status.Errorf(codes.Internal, "create blob directory: %v", err)
	}
	cas, err := state.OpenRoot("cas")
	if err != nil {
		return nil, status.Errorf(codes.Internal, "open blob directory: %v", err)
	}
	return cas, nil
}

// get returns a stored blob, or NotFound when no blob has the digest's hash
// and size. A file whose content no longer matches its name is removed; a
// valid blob asked for with the wrong size stays.
func (s *server) get(d *repb.Digest) ([]byte, error) {
	if err := checkDigest(d); err != nil {
		return nil, err
	}
	if d.SizeBytes == 0 && d.Hash == emptyHash {
		return []byte{}, nil
	}
	cas, err := s.openCAS()
	if err != nil {
		return nil, err
	}
	defer cas.Close()
	data, err := cas.ReadFile(d.Hash)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, status.Errorf(codes.NotFound, "blob %s/%d not found", d.Hash, d.SizeBytes)
	}
	if err != nil {
		return nil, status.Errorf(codes.Internal, "read blob %s: %v", d.Hash, err)
	}
	actual := digestOf(data)
	if actual.Hash != d.Hash {
		cas.Remove(d.Hash)
	}
	if !proto.Equal(actual, d) {
		return nil, status.Errorf(codes.NotFound, "blob %s/%d not found", d.Hash, d.SizeBytes)
	}
	return data, nil
}

func has(cas *os.Root, d *repb.Digest) bool {
	if d.SizeBytes == 0 && d.Hash == emptyHash {
		return true
	}
	info, err := cas.Stat(d.Hash)
	return err == nil && info.Mode().IsRegular() && info.Size() == d.SizeBytes
}

// put stores data under its SHA-256. The name appears only after the bytes
// are synced, so readers never see a partial blob, and a repeat is a no-op.
func (s *server) put(data []byte) (*repb.Digest, error) {
	d := digestOf(data)
	if err := checkDigest(d); err != nil {
		return nil, err
	}
	cas, err := s.openCAS()
	if err != nil {
		return nil, err
	}
	defer cas.Close()
	if has(cas, d) {
		return d, nil
	}
	tmp := ".tmp-" + rand.Text()
	f, err := cas.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "create blob %s: %v", d.Hash, err)
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = cas.Rename(tmp, d.Hash)
	}
	if err != nil {
		cas.Remove(tmp)
		return nil, status.Errorf(codes.Internal, "write blob %s: %v", d.Hash, err)
	}
	return d, nil
}

func (s *server) FindMissingBlobs(ctx context.Context, req *repb.FindMissingBlobsRequest) (*repb.FindMissingBlobsResponse, error) {
	if err := checkRequest(req.InstanceName, req.DigestFunction); err != nil {
		return nil, err
	}
	for _, d := range req.BlobDigests {
		if err := checkDigest(d); err != nil {
			return nil, err
		}
	}
	cas, err := s.openCAS()
	if err != nil {
		return nil, err
	}
	defer cas.Close()
	resp := &repb.FindMissingBlobsResponse{}
	for _, d := range req.BlobDigests {
		if !has(cas, d) {
			resp.MissingBlobDigests = append(resp.MissingBlobDigests, d)
		}
	}
	return resp, nil
}

func (s *server) BatchUpdateBlobs(ctx context.Context, req *repb.BatchUpdateBlobsRequest) (*repb.BatchUpdateBlobsResponse, error) {
	if err := checkRequest(req.InstanceName, req.DigestFunction); err != nil {
		return nil, err
	}
	total := 0
	for _, r := range req.Requests {
		total += len(r.Data)
	}
	if total > maxBatchTotalSize {
		return nil, status.Errorf(codes.InvalidArgument, "batch holds %d bytes; the limit is %d", total, maxBatchTotalSize)
	}
	resp := &repb.BatchUpdateBlobsResponse{}
	for _, r := range req.Requests {
		err := checkDigest(r.Digest)
		if err == nil && r.Compressor != repb.Compressor_IDENTITY {
			err = status.Errorf(codes.InvalidArgument, "compressor %s is not supported", r.Compressor)
		}
		if got := digestOf(r.Data); err == nil && !proto.Equal(got, r.Digest) {
			err = status.Errorf(codes.InvalidArgument, "data is %s/%d", got.Hash, got.SizeBytes)
		}
		if err == nil {
			_, err = s.put(r.Data)
		}
		resp.Responses = append(resp.Responses, &repb.BatchUpdateBlobsResponse_Response{Digest: r.Digest, Status: status.Convert(err).Proto()})
	}
	return resp, nil
}

func (s *server) BatchReadBlobs(ctx context.Context, req *repb.BatchReadBlobsRequest) (*repb.BatchReadBlobsResponse, error) {
	if err := checkRequest(req.InstanceName, req.DigestFunction); err != nil {
		return nil, err
	}
	var total int64
	for _, d := range req.Digests {
		if err := checkDigest(d); err != nil {
			return nil, err
		}
		total += d.SizeBytes
	}
	if total > maxBatchTotalSize {
		return nil, status.Errorf(codes.InvalidArgument, "batch reads %d bytes; the limit is %d", total, maxBatchTotalSize)
	}
	resp := &repb.BatchReadBlobsResponse{}
	for _, d := range req.Digests {
		data, err := s.get(d)
		resp.Responses = append(resp.Responses, &repb.BatchReadBlobsResponse_Response{Digest: d, Data: data, Status: status.Convert(err).Proto()})
	}
	return resp, nil
}

// GetTree streams each distinct Directory reachable from the root, breadth
// first. A page ends at page_size directories (default 1000) or
// maxBatchTotalSize bytes; its token counts the directories sent before the
// next page. A missing subdirectory is omitted; a missing root is NotFound.
func (s *server) GetTree(req *repb.GetTreeRequest, stream grpc.ServerStreamingServer[repb.GetTreeResponse]) error {
	if err := checkRequest(req.InstanceName, req.DigestFunction); err != nil {
		return err
	}
	if err := checkDigest(req.RootDigest); err != nil {
		return err
	}
	pageSize := int(req.PageSize)
	if pageSize <= 0 {
		pageSize = 1000
	}
	skip := 0
	if req.PageToken != "" {
		n, err := strconv.Atoi(req.PageToken)
		if err != nil || n < 0 {
			return status.Errorf(codes.InvalidArgument, "page token %q was not issued by this server", req.PageToken)
		}
		skip = n
	}
	queue := []*repb.Digest{req.RootDigest}
	seen := map[string]bool{req.RootDigest.Hash: true}
	page, pageBytes := &repb.GetTreeResponse{}, 0
	for walked := 0; len(queue) > 0; {
		if err := stream.Context().Err(); err != nil {
			return status.FromContextError(err).Err()
		}
		d := queue[0]
		queue = queue[1:]
		data, err := s.get(d)
		if status.Code(err) == codes.NotFound && walked > 0 {
			continue
		}
		if err != nil {
			return err
		}
		dir := &repb.Directory{}
		if err := proto.Unmarshal(data, dir); err != nil {
			return status.Errorf(codes.InvalidArgument, "blob %s is not a Directory: %v", d.Hash, err)
		}
		for _, child := range dir.Directories {
			if err := checkDigest(child.Digest); err != nil {
				return err
			}
			if !seen[child.Digest.Hash] {
				seen[child.Digest.Hash] = true
				queue = append(queue, child.Digest)
			}
		}
		if walked++; walked <= skip {
			continue
		}
		if len(page.Directories) > 0 && (len(page.Directories) == pageSize || pageBytes+len(data) > maxBatchTotalSize) {
			page.NextPageToken = strconv.Itoa(walked - 1)
			if err := stream.Send(page); err != nil {
				return err
			}
			page, pageBytes = &repb.GetTreeResponse{}, 0
		}
		page.Directories = append(page.Directories, dir)
		pageBytes += len(data)
	}
	return stream.Send(page)
}
