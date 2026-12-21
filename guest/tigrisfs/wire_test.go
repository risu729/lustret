package cfg

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go/aws"
	"github.com/aws/aws-sdk-go/aws/credentials"
	"github.com/aws/aws-sdk-go/aws/session"
	"github.com/aws/aws-sdk-go/service/s3"
)

// The loopback receiver deliberately omits HTTP 100. Exercise TigrisFS's
// actual flag parser and AWS transport, including multipart upload.
func TestLustretWire(t *testing.T) {
	for _, tc := range []struct {
		name      string
		bytes     int
		optIn     bool
		multipart bool
		expect    string
	}{
		{"small", 256 << 10, false, false, ""},
		{"default", 4 << 20, false, false, "100-continue"},
		{"opt-in", 4 << 20, true, false, ""},
		{"multipart", 8 << 20, true, true, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			if err := listener.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
				t.Fatal(err)
			}

			var args []string
			if tc.optIn {
				args = append(args, "--no-100-continue")
			}
			flags := populateFlagsAs(t, 1000, 1000, args...)
			flags.Endpoint = "http://" + listener.Addr().String()
			flags.HTTPTimeout = 30 * time.Second
			config := flags.Backend.(*S3Config)
			config.Credentials = credentials.AnonymousCredentials
			config.Session = &session.Session{}
			config.Region = "us-east-1"
			settings, err := config.ToAwsConfig(flags)
			if err != nil {
				t.Fatal(err)
			}
			client := s3.New(session.Must(session.NewSession(settings.WithS3ForcePathStyle(true))))
			data := bytes.Repeat([]byte("."), tc.bytes)
			done := make(chan error, 1)
			go func() {
				if tc.multipart {
					_, err := client.UploadPart(&s3.UploadPartInput{
						Bucket: aws.String("fixture"), Key: aws.String("object"),
						PartNumber: aws.Int64(1), UploadId: aws.String("upload"), Body: bytes.NewReader(data),
					})
					done <- err
				} else {
					_, err := client.PutObject(&s3.PutObjectInput{
						Bucket: aws.String("fixture"), Key: aws.String("object"), Body: bytes.NewReader(data),
					})
					done <- err
				}
			}()

			con, err := listener.Accept()
			if err != nil {
				t.Fatal(err)
			}
			defer con.Close()
			if err := con.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
				t.Fatal(err)
			}
			request, err := http.ReadRequest(bufio.NewReader(con))
			if err != nil {
				t.Fatal(err)
			}
			defer request.Body.Close()
			start := time.Now()
			multipart := request.URL.Query().Get("partNumber") != ""
			if request.Method != "PUT" || multipart != tc.multipart || request.Header.Get("Expect") != tc.expect {
				t.Fatal("unexpected operation or Expect header")
			}
			body := make([]byte, len(data))
			if _, err := io.ReadFull(request.Body, body[:1]); err != nil {
				t.Fatal(err)
			}
			delay := time.Since(start)
			if _, err := io.ReadFull(request.Body, body[1:]); err != nil {
				t.Fatal(err)
			}
			if n, err := io.Copy(io.Discard, request.Body); err != nil || n != 0 || sha256.Sum256(body) != sha256.Sum256(data) {
				t.Fatal("payload length or digest changed")
			}
			if _, err := io.WriteString(con, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nETag: \"fixture\"\r\nConnection: close\r\n\r\n"); err != nil {
				t.Fatal(err)
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			t.Logf("size=%d expect=%q delay=%s", len(data), tc.expect, delay)
			if (delay > 5*time.Second) != (tc.expect != "") {
				t.Fatal("unexpected first body byte delay")
			}
		})
	}
}
