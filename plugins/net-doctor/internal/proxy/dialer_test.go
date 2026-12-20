package proxy

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

func TestHTTPConnectDialer(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		br := bufio.NewReader(conn)
		_, _ = http.ReadRequest(br)
		_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection established\r\n\r\n")
		_, _ = io.WriteString(conn, "OK")
	}()

	dial, err := BuildDialer(model.RouteSpec{Type: "http", ProxyURL: "http://" + ln.Addr().String()}, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	c, err := dial(context.Background(), "tcp", "example.com:443")
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	defer c.Close()
	buf, err := io.ReadAll(c)
	if err != nil || string(buf) != "OK" {
		t.Fatalf("unexpected tunnel data: %q err=%v", string(buf), err)
	}
}

func TestSOCKS5Dialer(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		greet := make([]byte, 3)
		if _, err := io.ReadFull(conn, greet); err != nil {
			return
		}
		_, _ = conn.Write([]byte{0x05, 0x00})
		reqHdr := make([]byte, 4)
		if _, err := io.ReadFull(conn, reqHdr); err != nil {
			return
		}
		var dlen [1]byte
		_, _ = io.ReadFull(conn, dlen[:])
		rest := make([]byte, int(dlen[0])+2)
		_, _ = io.ReadFull(conn, rest)
		_, _ = conn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0})
		_, _ = io.WriteString(conn, "SOCKS_OK")
	}()

	dial, err := BuildDialer(model.RouteSpec{Type: "socks5", ProxyURL: "socks5://" + ln.Addr().String()}, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	c, err := dial(context.Background(), "tcp", "example.com:443")
	if err != nil {
		t.Fatalf("socks5 dial failed: %v", err)
	}
	defer c.Close()
	buf, err := io.ReadAll(c)
	if err != nil || string(buf) != "SOCKS_OK" {
		t.Fatalf("unexpected socks5 data: %q err=%v", string(buf), err)
	}
}
