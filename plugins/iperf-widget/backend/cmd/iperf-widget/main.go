// Command iperf-widget is the standalone iperf-widget backend binary. It wires the session manager to the Unix-socket
// HTTP API and stops on SIGINT or SIGTERM.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/Eralde/mndw-examples/plugins/iperf-widget/backend/internal/httpapi"
	"github.com/Eralde/mndw-examples/plugins/iperf-widget/backend/internal/session"
)

func main() {
	service, err := httpapi.New(session.NewManager())
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)

		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)

	defer stop()

	if err := service.Run(ctx); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)

		os.Exit(1)
	}
}
