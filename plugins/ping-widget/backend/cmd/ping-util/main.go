// Command ping-util is the standalone ping-widget backend binary. It loads persisted hosts and stats, starts sampling,
// and serves the HTTP API on the daemon-provided Unix socket.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/Eralde/mndw-examples/plugins/ping-widget/backend/internal/daemon"
	"github.com/Eralde/mndw-examples/plugins/ping-widget/backend/internal/httpapi"
)

func main() {
	server, err := daemon.NewServer()
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)

		os.Exit(1)
	}

	service, err := httpapi.New(server)
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)

		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)

	defer stop()

	server.Start(ctx)

	if err := service.Run(ctx); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)

		os.Exit(1)
	}
}
