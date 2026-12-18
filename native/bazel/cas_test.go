package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
	"google.golang.org/protobuf/proto"
)

func casClient(t *testing.T) (*server, repb.ContentAddressableStorageClient) {
	t.Helper()
	s := &server{root: t.TempDir()}
	lis := bufconn.Listen(1 << 20)
	g := grpc.NewServer()
	repb.RegisterContentAddressableStorageServer(g, s)
	go g.Serve(lis)
	t.Cleanup(g.Stop)
	conn, err := grpc.NewClient("passthrough:///cas",
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return lis.DialContext(ctx) }),
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return s, repb.NewContentAddressableStorageClient(conn)
}

func sha(data []byte) *repb.Digest {
	sum := sha256.Sum256(data)
	return &repb.Digest{Hash: hex.EncodeToString(sum[:]), SizeBytes: int64(len(data))}
}

func wantCode(t *testing.T, err error, want codes.Code) {
	t.Helper()
	if got := status.Code(err); got != want {
		t.Fatalf("code %v (%v), want %v", got, err, want)
	}
}

func TestPutGetRoundTripLeavesOnlyTheBlob(t *testing.T) {
	s, _ := casClient(t)
	data := []byte("hello fabric")
	d, err := s.put(data)
	if err != nil {
		t.Fatal(err)
	}
	if !proto.Equal(d, sha(data)) {
		t.Fatalf("digest %v, want %v", d, sha(data))
	}
	if _, err := s.put(data); err != nil {
		t.Fatalf("second put: %v", err)
	}
	got, err := s.get(d)
	if err != nil || string(got) != string(data) {
		t.Fatalf("get = %q, %v", got, err)
	}
	entries, err := os.ReadDir(filepath.Join(s.root, "cas"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != d.Hash {
		t.Fatalf("blob directory holds %v, want only %s", entries, d.Hash)
	}
}

func TestGetEmptyBlobNeedsNoStorage(t *testing.T) {
	s, _ := casClient(t)
	got, err := s.get(sha(nil))
	if err != nil || len(got) != 0 {
		t.Fatalf("get empty = %q, %v", got, err)
	}
}

func TestGetRefusesBadAndMissingDigests(t *testing.T) {
	s, _ := casClient(t)
	_, err := s.get(sha([]byte("absent")))
	wantCode(t, err, codes.NotFound)
	for _, d := range []*repb.Digest{
		nil,
		{Hash: "abc", SizeBytes: 1},
		{Hash: sha([]byte("x")).Hash, SizeBytes: -1},
		{Hash: "../" + sha([]byte("x")).Hash[3:], SizeBytes: 1},
		{Hash: "A" + sha([]byte("x")).Hash[1:], SizeBytes: 1},
	} {
		_, err := s.get(d)
		wantCode(t, err, codes.InvalidArgument)
	}
}

func TestGetWithWrongSizeKeepsValidBlob(t *testing.T) {
	s, _ := casClient(t)
	data := []byte("valid")
	d, err := s.put(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, size := range []int64{0, d.SizeBytes - 1, d.SizeBytes + 1} {
		_, err := s.get(&repb.Digest{Hash: d.Hash, SizeBytes: size})
		wantCode(t, err, codes.NotFound)
	}
	if got, err := s.get(d); err != nil || string(got) != "valid" {
		t.Fatalf("valid blob lost after wrong-size reads: %q, %v", got, err)
	}
}

func TestBlobsAboveTheByteStreamLimitAreRefused(t *testing.T) {
	s, _ := casClient(t)
	_, err := s.get(&repb.Digest{Hash: sha(nil).Hash, SizeBytes: maxByteStreamBlob + 1})
	wantCode(t, err, codes.InvalidArgument)
	_, err = s.put(make([]byte, maxByteStreamBlob+1))
	wantCode(t, err, codes.InvalidArgument)
}

func TestGetDropsCorruptBlob(t *testing.T) {
	s, _ := casClient(t)
	data := []byte("original")
	d, err := s.put(data)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(s.root, "cas", d.Hash)
	if err := os.WriteFile(file, []byte("tampered"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = s.get(d)
	wantCode(t, err, codes.NotFound)
	if _, err := os.Stat(file); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("corrupt blob kept: %v", err)
	}
	if _, err := s.put(data); err != nil {
		t.Fatal(err)
	}
	if got, err := s.get(d); err != nil || string(got) != "original" {
		t.Fatalf("after reupload get = %q, %v", got, err)
	}
}

func TestRequestsRefuseOtherInstancesAndDigestFunctions(t *testing.T) {
	_, c := casClient(t)
	ctx := context.Background()
	_, err := c.FindMissingBlobs(ctx, &repb.FindMissingBlobsRequest{InstanceName: "other"})
	wantCode(t, err, codes.InvalidArgument)
	_, err = c.BatchReadBlobs(ctx, &repb.BatchReadBlobsRequest{DigestFunction: repb.DigestFunction_SHA1})
	wantCode(t, err, codes.InvalidArgument)
	_, err = c.BatchUpdateBlobs(ctx, &repb.BatchUpdateBlobsRequest{InstanceName: "other"})
	wantCode(t, err, codes.InvalidArgument)
	_, err = c.FindMissingBlobs(ctx, &repb.FindMissingBlobsRequest{DigestFunction: repb.DigestFunction_SHA256})
	wantCode(t, err, codes.OK)
}

func TestBatchUpdateFindMissingAndRead(t *testing.T) {
	_, c := casClient(t)
	ctx := context.Background()
	a, b, absent := []byte("alpha"), []byte("beta"), []byte("absent")

	up, err := c.BatchUpdateBlobs(ctx, &repb.BatchUpdateBlobsRequest{Requests: []*repb.BatchUpdateBlobsRequest_Request{
		{Digest: sha(a), Data: a},
		{Digest: sha(b), Data: []byte("not beta")},
		{Digest: sha(b), Data: b, Compressor: repb.Compressor_ZSTD},
		{Digest: &repb.Digest{Hash: "bad"}, Data: b},
	}})
	if err != nil {
		t.Fatal(err)
	}
	want := []codes.Code{codes.OK, codes.InvalidArgument, codes.InvalidArgument, codes.InvalidArgument}
	for i, r := range up.Responses {
		if codes.Code(r.GetStatus().GetCode()) != want[i] {
			t.Fatalf("update %d: %v, want %v", i, r.Status, want[i])
		}
	}

	missing, err := c.FindMissingBlobs(ctx, &repb.FindMissingBlobsRequest{BlobDigests: []*repb.Digest{sha(a), sha(b), sha(nil)}})
	if err != nil {
		t.Fatal(err)
	}
	if len(missing.MissingBlobDigests) != 1 || !proto.Equal(missing.MissingBlobDigests[0], sha(b)) {
		t.Fatalf("missing %v, want only beta", missing.MissingBlobDigests)
	}
	_, err = c.FindMissingBlobs(ctx, &repb.FindMissingBlobsRequest{BlobDigests: []*repb.Digest{{Hash: "bad"}}})
	wantCode(t, err, codes.InvalidArgument)

	read, err := c.BatchReadBlobs(ctx, &repb.BatchReadBlobsRequest{Digests: []*repb.Digest{sha(a), sha(absent)}})
	if err != nil {
		t.Fatal(err)
	}
	if r := read.Responses[0]; r.GetStatus().GetCode() != 0 || string(r.Data) != "alpha" || r.Compressor != repb.Compressor_IDENTITY {
		t.Fatalf("read alpha: %v", r)
	}
	if r := read.Responses[1]; codes.Code(r.GetStatus().GetCode()) != codes.NotFound || len(r.Data) != 0 {
		t.Fatalf("read absent: %v", r)
	}
}

func TestBatchesRefuseMoreThanTheLimit(t *testing.T) {
	_, c := casClient(t)
	ctx := context.Background()
	_, err := c.BatchReadBlobs(ctx, &repb.BatchReadBlobsRequest{Digests: []*repb.Digest{
		{Hash: sha([]byte("a")).Hash, SizeBytes: maxBatchTotalSize},
		{Hash: sha([]byte("b")).Hash, SizeBytes: 1},
	}})
	wantCode(t, err, codes.InvalidArgument)

	big := make([]byte, maxBatchTotalSize/2+1)
	small := []byte("x")
	_, err = c.BatchUpdateBlobs(ctx, &repb.BatchUpdateBlobsRequest{Requests: []*repb.BatchUpdateBlobsRequest_Request{
		{Digest: sha(big), Data: big},
		{Digest: sha(small), Data: small},
		{Digest: sha(big), Data: big},
	}}, grpc.MaxCallSendMsgSize(8<<20))
	if status.Code(err) != codes.InvalidArgument && status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("oversized update: %v", err)
	}
	missing, err := c.FindMissingBlobs(ctx, &repb.FindMissingBlobsRequest{BlobDigests: []*repb.Digest{sha(small)}})
	if err != nil || len(missing.MissingBlobDigests) != 1 {
		t.Fatalf("refused batch stored blobs: %v, %v", missing, err)
	}
}

func TestBatchUpdateAtTheLimit(t *testing.T) {
	_, c := casClient(t)
	data := make([]byte, maxBatchTotalSize)
	data[0] = 1
	up, err := c.BatchUpdateBlobs(context.Background(), &repb.BatchUpdateBlobsRequest{Requests: []*repb.BatchUpdateBlobsRequest_Request{
		{Digest: sha(data), Data: data},
	}})
	if err != nil || up.Responses[0].GetStatus().GetCode() != 0 {
		t.Fatalf("update at limit: %v, %v", up, err)
	}
}

// putDir stores a Directory and returns its digest.
func putDir(t *testing.T, s *server, dir *repb.Directory) *repb.Digest {
	t.Helper()
	data, err := proto.Marshal(dir)
	if err != nil {
		t.Fatal(err)
	}
	d, err := s.put(data)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func readTree(t *testing.T, c repb.ContentAddressableStorageClient, req *repb.GetTreeRequest) ([]*repb.GetTreeResponse, error) {
	t.Helper()
	stream, err := c.GetTree(context.Background(), req)
	if err != nil {
		return nil, err
	}
	var pages []*repb.GetTreeResponse
	for {
		page, err := stream.Recv()
		if err == io.EOF {
			return pages, nil
		}
		if err != nil {
			return pages, err
		}
		pages = append(pages, page)
	}
}

func TestGetTreeWalksPagesAndResumes(t *testing.T) {
	s, c := casClient(t)
	leaf := &repb.Directory{Files: []*repb.FileNode{{Name: "f", Digest: sha([]byte("f"))}}}
	leafD := putDir(t, s, leaf)
	gone := &repb.Directory{Files: []*repb.FileNode{{Name: "gone", Digest: sha([]byte("g"))}}}
	goneData, _ := proto.Marshal(gone)
	mid := &repb.Directory{Directories: []*repb.DirectoryNode{{Name: "leaf", Digest: leafD}}}
	midD := putDir(t, s, mid)
	root := &repb.Directory{Directories: []*repb.DirectoryNode{
		{Name: "a", Digest: midD},
		{Name: "b", Digest: leafD},
		{Name: "missing", Digest: sha(goneData)},
	}}
	rootD := putDir(t, s, root)

	pages, err := readTree(t, c, &repb.GetTreeRequest{RootDigest: rootD, PageSize: 2})
	if err != nil {
		t.Fatal(err)
	}
	var got []*repb.Directory
	for _, p := range pages {
		got = append(got, p.Directories...)
	}
	want := []*repb.Directory{root, mid, leaf}
	if len(got) != len(want) {
		t.Fatalf("got %d directories, want %d", len(got), len(want))
	}
	for i := range want {
		if !proto.Equal(got[i], want[i]) {
			t.Fatalf("directory %d = %v, want %v", i, got[i], want[i])
		}
	}
	if len(pages) != 2 || pages[0].NextPageToken == "" || pages[1].NextPageToken != "" {
		t.Fatalf("pages %v", pages)
	}

	rest, err := readTree(t, c, &repb.GetTreeRequest{RootDigest: rootD, PageToken: pages[0].NextPageToken})
	if err != nil {
		t.Fatal(err)
	}
	if len(rest) != 1 || len(rest[0].Directories) != 1 || !proto.Equal(rest[0].Directories[0], leaf) {
		t.Fatalf("resumed pages %v", rest)
	}
}

func TestGetTreeRefusals(t *testing.T) {
	s, c := casClient(t)
	_, err := readTree(t, c, &repb.GetTreeRequest{RootDigest: sha([]byte("no root"))})
	wantCode(t, err, codes.NotFound)
	_, err = readTree(t, c, &repb.GetTreeRequest{RootDigest: sha(nil), PageToken: "x"})
	wantCode(t, err, codes.InvalidArgument)
	_, err = readTree(t, c, &repb.GetTreeRequest{RootDigest: sha(nil), InstanceName: "other"})
	wantCode(t, err, codes.InvalidArgument)
	notDir, err := s.put([]byte{0xff, 0xff})
	if err != nil {
		t.Fatal(err)
	}
	_, err = readTree(t, c, &repb.GetTreeRequest{RootDigest: notDir})
	wantCode(t, err, codes.InvalidArgument)
}
