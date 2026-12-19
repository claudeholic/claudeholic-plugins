package main

// Pairing output for a bridge that runs detached, without a terminal.
//
// The upstream bridge prints only the first QR code to stdout. WhatsApp rotates
// the code every ~20 s, so a bridge started in the background (its stdout goes to
// a log file) could never be paired. These helpers write every current code to
// files in ./pairing/ (relative to the bridge's working directory, next to
// ./store/), where another program (the plugin's `whatsapp-ctl pair`) shows it:
//
//	pairing/qr.txt           raw QR payload
//	pairing/qr-terminal.txt  half-block rendering for a terminal
//	pairing/qr.png           image to open in a viewer
//	pairing/link-code.txt    linking code (when started with --pair-phone)
//	pairing/status.txt       "waiting", "success" or "timeout"
//
// Files are written atomically (temp file + rename), so a reader never sees half
// a file. They are removed after a successful pairing.

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/mdp/qrterminal"
	"go.mau.fi/whatsmeow"
	waLog "go.mau.fi/whatsmeow/util/log"
	"rsc.io/qr"
)

const pairingDir = "pairing"

func writeFileAtomic(name string, data []byte) error {
	if err := os.MkdirAll(pairingDir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(pairingDir, name)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// writePairingQR stores the current QR code in every form the plugin needs.
func writePairingQR(code string) error {
	var sb strings.Builder
	qrterminal.GenerateHalfBlock(code, qrterminal.L, &sb)
	if err := writeFileAtomic("qr-terminal.txt", []byte(sb.String())); err != nil {
		return err
	}
	c, err := qr.Encode(code, qr.L)
	if err != nil {
		return err
	}
	c.Scale = 8
	if err := writeFileAtomic("qr.png", c.PNG()); err != nil {
		return err
	}
	if err := writeFileAtomic("qr.txt", []byte(code+"\n")); err != nil {
		return err
	}
	return writePairingStatus("waiting")
}

// writePairingLinkCode stores the typed linking code (--pair-phone flow).
func writePairingLinkCode(code string) error {
	if err := writeFileAtomic("link-code.txt", []byte(code+"\n")); err != nil {
		return err
	}
	return writePairingStatus("waiting")
}

func writePairingStatus(status string) error {
	return writeFileAtomic("status.txt", []byte(status+"\n"))
}

// clearPairingCodes removes stale codes and leaves the final status.
func clearPairingCodes(status string) {
	for _, n := range []string{"qr.txt", "qr-terminal.txt", "qr.png", "link-code.txt"} {
		_ = os.Remove(filepath.Join(pairingDir, n))
	}
	_ = writePairingStatus(status)
}

// signalConnected reports a successful pairing on the one-slot channel main()
// waits on, without blocking. Both the PairSuccess event handler and the QR
// channel's "success" item report the same pairing; whichever comes second must
// not block. (A blocking send in the QR loop hung main() forever after every QR
// pairing: the PairSuccess handler is registered before GetQRChannel's handler,
// so it runs first and fills the slot. Events such as the history sync kept
// being processed, but the REST API never started until the bridge was
// restarted.)
func signalConnected(connected chan<- bool) {
	select {
	case connected <- true:
	default:
	}
}

// showQRCodes prints every QR code from whatsmeow's QR channel, keeps the current
// one in ./pairing/, and returns once the channel reports success or timeout (or
// is closed).
func showQRCodes(qrChan <-chan whatsmeow.QRChannelItem, connected chan<- bool, logger waLog.Logger) {
	for evt := range qrChan {
		switch evt.Event {
		case "code":
			fmt.Println("\nScan this QR code with your WhatsApp app:")
			qrterminal.GenerateHalfBlock(evt.Code, qrterminal.L, os.Stdout)
			fmt.Println("\nWaiting for QR code scan...")
			if err := writePairingQR(evt.Code); err != nil {
				logger.Warnf("Could not write pairing QR files: %v", err)
			}
		case "success":
			clearPairingCodes("success")
			signalConnected(connected)
			return
		case "timeout":
			clearPairingCodes("timeout")
			logger.Warnf("QR code timed out")
			return
		}
	}
}
