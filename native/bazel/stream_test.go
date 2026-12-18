package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"strings"
	"testing"

	"google.golang.org/genproto/googleapis/bytestream"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

const testUploadPrefix = "uploads/290b130c-bf9d-4d31-b4f4-0bee8e68dfac/"

func newByteStreamClient(t *testing.T) bytestream.ByteStreamClient {
	t.Helper()
	listener := bufconn.Listen(1 << 20)
	rpc := grpc.NewServer()
	bytestream.RegisterByteStreamServer(rpc, &server{root: t.TempDir()})
	go rpc.Serve(listener)
	t.Cleanup(rpc.Stop)
	conn, err := grpc.NewClient("passthrough:///bytestream-test",
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
			return listener.DialContext(ctx)
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return bytestream.NewByteStreamClient(conn)
}

func testBlobName(data []byte) string {
	return fmt.Sprintf("blobs/%x/%d", sha256.Sum256(data), len(data))
}

func writeByteStream(t *testing.T, client bytestream.ByteStreamClient, requests ...*bytestream.WriteRequest) (*bytestream.WriteResponse, error) {
	t.Helper()
	stream, err := client.Write(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, request := range requests {
		if err := stream.Send(request); err != nil {
			if err != io.EOF {
				t.Fatal(err)
			}
			break
		}
	}
	return stream.CloseAndRecv()
}

func TestByteStreamRoundTrip(t *testing.T) {
	client := newByteStreamClient(t)
	data := make([]byte, 5<<20)
	rand.NewChaCha8([32]byte{1}).Read(data)
	readName := testBlobName(data)
	writeName := testUploadPrefix + readName + "/optional/upload-metadata"
	query := &bytestream.QueryWriteStatusRequest{ResourceName: writeName}
	if _, err := client.QueryWriteStatus(t.Context(), query); status.Code(err) != codes.NotFound {
		t.Fatalf("query before upload: got %v, want NotFound", err)
	}

	var requests []*bytestream.WriteRequest
	for offset := 0; offset < len(data); offset += 256 << 10 {
		end := min(offset+(256<<10), len(data))
		requests = append(requests, &bytestream.WriteRequest{
			WriteOffset: int64(offset),
			Data:        data[offset:end],
		})
	}
	requests[0].ResourceName = writeName
	requests[1].ResourceName = writeName
	requests = append(requests, &bytestream.WriteRequest{
		WriteOffset: int64(len(data)),
		FinishWrite: true,
	})
	written, err := writeByteStream(t, client, requests...)
	if err != nil || written.GetCommittedSize() != int64(len(data)) {
		t.Fatalf("write: got %v, %v", written, err)
	}
	state, err := client.QueryWriteStatus(t.Context(), query)
	if err != nil || !state.GetComplete() || state.GetCommittedSize() != int64(len(data)) {
		t.Fatalf("query after upload: got %v, %v", state, err)
	}
	written, err = writeByteStream(t, client, &bytestream.WriteRequest{ResourceName: writeName})
	if err != nil || written.GetCommittedSize() != int64(len(data)) {
		t.Fatalf("write existing blob: got %v, %v", written, err)
	}

	for _, tc := range []struct {
		name   string
		offset int64
		limit  int64
		end    int64
	}{
		{name: "full", end: int64(len(data))},
		{name: "range", offset: 19, limit: 200000, end: 200019},
		{name: "limit past end", offset: int64(len(data) - 3), limit: 100, end: int64(len(data))},
		{name: "at end", offset: int64(len(data)), end: int64(len(data))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stream, err := client.Read(t.Context(), &bytestream.ReadRequest{
				ResourceName: readName,
				ReadOffset:   tc.offset,
				ReadLimit:    tc.limit,
			})
			if err != nil {
				t.Fatal(err)
			}
			var got []byte
			frames := 0
			for {
				part, err := stream.Recv()
				if err == io.EOF {
					break
				}
				if err != nil {
					t.Fatal(err)
				}
				got = append(got, part.GetData()...)
				frames++
			}
			if want := data[tc.offset:tc.end]; !bytes.Equal(got, want) {
				t.Fatalf("read returned incorrect bytes, got %d bytes, want %d", len(got), len(want))
			}
			if tc.name == "full" && frames < 2 {
				t.Fatalf("expected multiple read frames, got %d", frames)
			}
		})
	}
}

func TestByteStreamRejectsInvalidWrites(t *testing.T) {
	client := newByteStreamClient(t)
	data := []byte("expected")
	name := testUploadPrefix + testBlobName(data)
	first := &bytestream.WriteRequest{ResourceName: name, Data: data[:4]}
	for _, tc := range []struct {
		name     string
		requests []*bytestream.WriteRequest
		code     codes.Code
	}{
		{name: "empty stream", code: codes.InvalidArgument},
		{name: "missing resource name", requests: []*bytestream.WriteRequest{{Data: data}}, code: codes.InvalidArgument},
		{name: "no finish", requests: []*bytestream.WriteRequest{{ResourceName: name, Data: data}}, code: codes.InvalidArgument},
		{name: "short data", requests: []*bytestream.WriteRequest{{ResourceName: name, Data: data[:4], FinishWrite: true}}, code: codes.InvalidArgument},
		{name: "excess data", requests: []*bytestream.WriteRequest{{ResourceName: name, Data: []byte("too large"), FinishWrite: true}}, code: codes.InvalidArgument},
		{name: "excess data in later frame", requests: []*bytestream.WriteRequest{first, {WriteOffset: 4, Data: []byte("extra"), FinishWrite: true}}, code: codes.InvalidArgument},
		{name: "wrong hash", requests: []*bytestream.WriteRequest{{ResourceName: name, Data: []byte("replaced"), FinishWrite: true}}, code: codes.InvalidArgument},
		{name: "uncommitted resume", requests: []*bytestream.WriteRequest{{ResourceName: name, WriteOffset: 4, Data: data[4:], FinishWrite: true}}, code: codes.Unimplemented},
		{name: "negative initial offset", requests: []*bytestream.WriteRequest{{ResourceName: name, WriteOffset: -1}}, code: codes.OutOfRange},
		{name: "offset gap", requests: []*bytestream.WriteRequest{first, {WriteOffset: 5, Data: data[4:], FinishWrite: true}}, code: codes.OutOfRange},
		{name: "offset overlap", requests: []*bytestream.WriteRequest{first, {WriteOffset: 3, Data: data[4:], FinishWrite: true}}, code: codes.OutOfRange},
		{name: "resource changed", requests: []*bytestream.WriteRequest{first, {ResourceName: name + "/other", WriteOffset: 4, Data: data[4:], FinishWrite: true}}, code: codes.InvalidArgument},
		{name: "sent after finish", requests: []*bytestream.WriteRequest{{ResourceName: name, Data: data, FinishWrite: true}, {WriteOffset: int64(len(data))}}, code: codes.InvalidArgument},
		{name: "over size cap", requests: []*bytestream.WriteRequest{{ResourceName: fmt.Sprintf("%sblobs/%x/%d", testUploadPrefix, sha256.Sum256(data), maxByteStreamBlob+1)}}, code: codes.InvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := writeByteStream(t, client, tc.requests...); status.Code(err) != tc.code {
				t.Fatalf("write: got %v, want %v", err, tc.code)
			}
			if _, err := client.QueryWriteStatus(t.Context(), &bytestream.QueryWriteStatusRequest{ResourceName: name}); status.Code(err) != codes.NotFound {
				t.Fatalf("query after rejected upload: got %v, want NotFound", err)
			}
		})
	}
	wrongDigest := testUploadPrefix + testBlobName([]byte("replaced"))
	if _, err := client.QueryWriteStatus(t.Context(), &bytestream.QueryWriteStatusRequest{ResourceName: wrongDigest}); status.Code(err) != codes.NotFound {
		t.Fatalf("bad hash data reached CAS: got %v, want NotFound", err)
	}
}

func TestByteStreamReadAndStatusErrors(t *testing.T) {
	client := newByteStreamClient(t)
	name := testBlobName([]byte("missing"))
	for _, tc := range []struct {
		name    string
		request *bytestream.ReadRequest
		code    codes.Code
	}{
		{name: "missing", request: &bytestream.ReadRequest{ResourceName: name}, code: codes.NotFound},
		{name: "negative offset", request: &bytestream.ReadRequest{ResourceName: name, ReadOffset: -1}, code: codes.OutOfRange},
		{name: "offset past end", request: &bytestream.ReadRequest{ResourceName: name, ReadOffset: 8}, code: codes.OutOfRange},
		{name: "negative limit", request: &bytestream.ReadRequest{ResourceName: name, ReadLimit: -1}, code: codes.InvalidArgument},
		{name: "uppercase hash", request: &bytestream.ReadRequest{ResourceName: "blobs/" + strings.ToUpper(strings.TrimPrefix(name, "blobs/"))}, code: codes.InvalidArgument},
		{name: "read suffix", request: &bytestream.ReadRequest{ResourceName: name + "/metadata"}, code: codes.InvalidArgument},
		{name: "instance", request: &bytestream.ReadRequest{ResourceName: "named/instance/" + name}, code: codes.Unimplemented},
		{name: "compression", request: &bytestream.ReadRequest{ResourceName: "compressed-blobs/zstd/" + strings.TrimPrefix(name, "blobs/")}, code: codes.Unimplemented},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stream, err := client.Read(t.Context(), tc.request)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := stream.Recv(); status.Code(err) != tc.code {
				t.Fatalf("read: got %v, want %v", err, tc.code)
			}
		})
	}
	for _, unsupported := range []string{
		"named/instance/" + testUploadPrefix + name,
		testUploadPrefix + "compressed-blobs/zstd/" + strings.TrimPrefix(name, "blobs/"),
	} {
		if _, err := writeByteStream(t, client, &bytestream.WriteRequest{ResourceName: unsupported}); status.Code(err) != codes.Unimplemented {
			t.Fatalf("write %q: got %v, want Unimplemented", unsupported, err)
		}
		query := &bytestream.QueryWriteStatusRequest{ResourceName: unsupported}
		if _, err := client.QueryWriteStatus(t.Context(), query); status.Code(err) != codes.Unimplemented {
			t.Fatalf("query %q: got %v, want Unimplemented", unsupported, err)
		}
	}
	empty, err := client.Read(t.Context(), &bytestream.ReadRequest{ResourceName: testBlobName(nil)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := empty.Recv(); err != io.EOF {
		t.Fatalf("read empty blob: got %v, want EOF", err)
	}
}
