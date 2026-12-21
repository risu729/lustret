package cfg

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"fmt"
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

func TestLocalContinueBehavior(t *testing.T) {
	for _, tc := range []struct {
		name   string
		args   []string
		size   int
		expect bool
		part   bool
	}{
		{"small", nil, 256 << 10, false, false},
		{"default", nil, 4 << 20, true, false},
		{"patch", []string{"--no-100-continue"}, 4 << 20, false, false},
		{"multipart", []string{"--no-100-continue"}, 8 << 20, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer server.Close()
			flags := populateFlagsAs(t, 1000, 1000, tc.args...)
			flags.Endpoint = "http://" + server.Addr().String()
			flags.HTTPTimeout = 16 * time.Second
			config := flags.Backend.(*S3Config)
			config.Credentials = credentials.AnonymousCredentials
			config.Session = &session.Session{}
			config.Region = "us-east-1"
			a, err := config.ToAwsConfig(flags)
			if err != nil {
				t.Fatal(err)
			}
			a.S3ForcePathStyle = aws.Bool(true)
			sess, err := session.NewSession(a)
			if err != nil {
				t.Fatal(err)
			}
			client := s3.New(sess)
			b := bytes.Repeat([]byte{0x2e}, tc.size)
			type sample struct {
				expect string
				first  time.Duration
				good   bool
				err    error
			}
			out := make(chan sample, 1)
			go func() {
				var r sample
				defer func() { out <- r }()
				con, err := server.Accept()
				if err != nil {
					r.err = err
					return
				}
				defer con.Close()
				con.SetDeadline(time.Now().Add(16 * time.Second))
				req, err := http.ReadRequest(bufio.NewReader(con))
				if err != nil {
					r.err = err
					return
				}
				defer req.Body.Close()
				t0 := time.Now()
				r.expect = req.Header.Get("Expect")
				if req.Method != "PUT" || (req.URL.Query().Get("partNumber") != "") != tc.part {
					r.err = fmt.Errorf("unexpected operation")
					return
				}
				// Deliberately omit any interim 100 response, as in the earlier proxy test.
				var first [1]byte
				if _, err := io.ReadFull(req.Body, first[:]); err != nil {
					r.err = err
					return
				}
				r.first = time.Since(t0)
				h := sha256.New()
				h.Write(first[:])
				n, err := io.Copy(h, req.Body)
				if err != nil {
					r.err = err
					return
				}
				want := sha256.Sum256(b)
				r.good = n+1 == int64(tc.size) && bytes.Equal(h.Sum(nil), want[:])
				_, r.err = io.WriteString(con, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nETag: \"fixture\"\r\nConnection: close\r\n\r\n")
			}()
			if tc.part {
				_, err = client.UploadPart(&s3.UploadPartInput{Bucket: aws.String("fixture"), Key: aws.String("blob"), UploadId: aws.String("fixture"), PartNumber: aws.Int64(1), Body: bytes.NewReader(b)})
			} else {
				_, err = client.PutObject(&s3.PutObjectInput{Bucket: aws.String("fixture"), Key: aws.String("blob"), Body: bytes.NewReader(b)})
			}
			if err != nil {
				t.Fatal(err)
			}
			r := <-out
			if r.err != nil {
				t.Fatal(r.err)
			}
			t.Logf("bytes=%d expect=%q delay_ms=%.3f sha256_and_length_match=%t", tc.size, r.expect, float64(r.first)/float64(time.Millisecond), r.good)
			if !r.good || (r.expect == "100-continue") != tc.expect || (r.first > 5*time.Second) != tc.expect {
				t.Fatal("unexpected HTTP behavior")
			}
		})
	}
}
