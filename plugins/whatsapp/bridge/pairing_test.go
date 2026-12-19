package main

import (
	"os"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	waLog "go.mau.fi/whatsmeow/util/log"
)

// After a QR pairing whatsmeow reports success twice: the PairSuccess event
// (main's handler, registered first, fills the one-slot channel) and then the QR
// channel's "success" item. showQRCodes must return in that situation instead of
// blocking on the full channel - a blocking send kept the REST API from ever
// starting (fixed in 0.2.2).
func TestShowQRCodesReturnsWhenPairSuccessAlreadySignalled(t *testing.T) {
	dir := t.TempDir()
	wd, _ := os.Getwd()
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(wd) }()

	connected := make(chan bool, 1)
	signalConnected(connected) // what the PairSuccess handler does first

	qrChan := make(chan whatsmeow.QRChannelItem, 2)
	qrChan <- whatsmeow.QRChannelItem{Event: "code", Code: "2@test,code"}
	qrChan <- whatsmeow.QRChannelSuccess
	// the channel stays open, as whatsmeow's does until it closes it itself

	done := make(chan struct{})
	go func() {
		showQRCodes(qrChan, connected, waLog.Noop)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("showQRCodes blocked after the QR success item (REST API would never start)")
	}
	select {
	case <-connected:
	default:
		t.Fatal("connected channel is empty; main() would not see the pairing")
	}
	if b, err := os.ReadFile("pairing/status.txt"); err != nil || string(b) != "success\n" {
		t.Fatalf("pairing/status.txt = %q, %v; want \"success\"", b, err)
	}
	if _, err := os.Stat("pairing/qr.png"); !os.IsNotExist(err) {
		t.Fatalf("pairing/qr.png should be removed after success (err=%v)", err)
	}
}

func TestShowQRCodesSignalsWhenFirst(t *testing.T) {
	dir := t.TempDir()
	wd, _ := os.Getwd()
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(wd) }()

	connected := make(chan bool, 1)
	qrChan := make(chan whatsmeow.QRChannelItem, 1)
	qrChan <- whatsmeow.QRChannelSuccess
	showQRCodes(qrChan, connected, waLog.Noop)
	select {
	case <-connected:
	default:
		t.Fatal("success from the QR channel alone must signal the pairing")
	}
	signalConnected(connected)
	signalConnected(connected) // second signal on a full channel must not block
}

func TestShowQRCodesTimeout(t *testing.T) {
	dir := t.TempDir()
	wd, _ := os.Getwd()
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(wd) }()

	connected := make(chan bool, 1)
	qrChan := make(chan whatsmeow.QRChannelItem, 1)
	qrChan <- whatsmeow.QRChannelTimeout
	showQRCodes(qrChan, connected, waLog.Noop)
	if len(connected) != 0 {
		t.Fatal("timeout must not signal a pairing")
	}
	if b, _ := os.ReadFile("pairing/status.txt"); string(b) != "timeout\n" {
		t.Fatalf("pairing/status.txt = %q, want \"timeout\"", b)
	}
}
