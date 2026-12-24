// Command view connects its standard streams to one view of the supervisor.
package main

import (
	"io"
	"net"
	"os"

	"github.com/risu729/lustret/guest/supervisor/internal/view"
)

func main() {
	if os.Geteuid() == 0 || len(os.Args) != 2 || view.Directory(os.Args[1]) == "" {
		os.Exit(2)
	}
	conn, err := net.DialUnix("unix", nil, view.Address(view.Directory(os.Args[1])))
	if err != nil {
		os.Exit(1)
	}
	// The view is over as soon as either side ends.
	ended := make(chan struct{}, 2)
	pass := func(to io.Writer, from io.Reader) {
		_, _ = io.Copy(to, from)
		ended <- struct{}{}
	}
	go pass(conn, os.Stdin)
	go pass(os.Stdout, conn)
	<-ended
	_ = conn.Close()
}
