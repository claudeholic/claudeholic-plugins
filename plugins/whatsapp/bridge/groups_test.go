package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
)

// fakeGroupAPI records the calls; nothing reaches WhatsApp.
type fakeGroupAPI struct {
	connected   bool
	registered  map[string]types.JID // "+<digits>" -> canonical JID; missing = not on WhatsApp
	createErr   error
	createResp  *types.GroupInfo
	updateErr   error
	updateResp  []types.GroupParticipant
	groupInfo   *types.GroupInfo
	groupErr    error
	lookups     [][]string
	created     []whatsmeow.ReqCreateGroup
	updated     [][]types.JID
	updateGroup types.JID
}

func (f *fakeGroupAPI) IsConnected() bool { return f.connected }

func (f *fakeGroupAPI) IsOnWhatsApp(_ context.Context, phones []string) ([]types.IsOnWhatsAppResponse, error) {
	f.lookups = append(f.lookups, phones)
	var out []types.IsOnWhatsAppResponse
	for _, p := range phones {
		jid, ok := f.registered[p]
		x := types.IsOnWhatsAppResponse{Query: p, IsIn: ok}
		if ok {
			x.JID = jid
			x.PhoneNumber = types.NewJID(strings.TrimPrefix(p, "+"), types.DefaultUserServer)
		}
		out = append(out, x)
	}
	return out, nil
}

func (f *fakeGroupAPI) CreateGroup(_ context.Context, req whatsmeow.ReqCreateGroup) (*types.GroupInfo, error) {
	f.created = append(f.created, req)
	return f.createResp, f.createErr
}

func (f *fakeGroupAPI) UpdateGroupParticipants(_ context.Context, jid types.JID, changes []types.JID, action whatsmeow.ParticipantChange) ([]types.GroupParticipant, error) {
	if action != whatsmeow.ParticipantChangeAdd {
		return nil, fmt.Errorf("unexpected action %s", action)
	}
	f.updateGroup = jid
	f.updated = append(f.updated, changes)
	return f.updateResp, f.updateErr
}

func (f *fakeGroupAPI) GetGroupInfo(_ context.Context, jid types.JID) (*types.GroupInfo, error) {
	return f.groupInfo, f.groupErr
}

func post(t *testing.T, h http.HandlerFunc, path string, body interface{}) (int, GroupResponse) {
	t.Helper()
	b, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(b))
	rec := httptest.NewRecorder()
	h(rec, req)
	var resp GroupResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("response is not JSON (%d): %s", rec.Code, rec.Body.String())
	}
	return rec.Code, resp
}

func TestParseParticipant(t *testing.T) {
	ok := map[string]string{
		"+48 600-100-200":               "pn:48600100200",
		"48600100200":                   "pn:48600100200",
		"(48) 600.100.200":              "pn:48600100200",
		"48600100200@s.whatsapp.net":    "pn:48600100200",
		"48600100200:12@s.whatsapp.net": "pn:48600100200",
		"184125298348272@lid":           "lid:184125298348272",
	}
	for in, want := range ok {
		ref, err := parseParticipant(in)
		if err != nil || ref.key() != want {
			t.Errorf("parseParticipant(%q) = %q, %v; want %q", in, ref.key(), err, want)
		}
	}
	bad := []string{"", "  ", "0600100200", "123", "1234567890123456", "Anna", "48600x", "120363@g.us",
		"abc@s.whatsapp.net", "48600100200@broadcast"}
	for _, in := range bad {
		if _, err := parseParticipant(in); err == nil {
			t.Errorf("parseParticipant(%q) accepted, want an error", in)
		}
	}
}

func TestParseParticipantsDedupAndSelf(t *testing.T) {
	refs, self, invalid := parseParticipants(
		[]string{"48600100200", "+48 600 100 200", "48600100200@s.whatsapp.net", "48500000001", "99@lid", "777@lid"},
		[]string{"48500000001", "777"})
	if len(invalid) != 0 {
		t.Fatalf("invalid = %v", invalid)
	}
	if len(refs) != 2 || refs[0].Phone != "48600100200" || refs[1].JID.User != "99" {
		t.Fatalf("refs = %+v", refs)
	}
	if len(self) != 2 {
		t.Fatalf("self = %v", self)
	}
}

func TestCreateGroupSuccessWithPartialFailure(t *testing.T) {
	lidAnna := types.NewJID("111111111111111", types.HiddenUserServer)
	pnBob := types.NewJID("48600100300", types.DefaultUserServer)
	groupJID := types.NewJID("120363000000000001", types.GroupServer)
	api := &fakeGroupAPI{
		connected: true,
		registered: map[string]types.JID{
			"+48600100200": lidAnna, // LID-migrated account
			"+48600100300": pnBob,
		},
		createResp: &types.GroupInfo{
			JID:       groupJID,
			GroupName: types.GroupName{Name: "Wycieczka żółw"},
			Participants: []types.GroupParticipant{
				{JID: types.NewJID("48500000001", types.DefaultUserServer), IsSuperAdmin: true},
				{JID: lidAnna, LID: lidAnna, PhoneNumber: types.NewJID("48600100200", types.DefaultUserServer)},
				{JID: pnBob, PhoneNumber: pnBob, Error: 403,
					AddRequest: &types.GroupParticipantAddRequest{Code: "x", Expiration: time.Unix(1900000000, 0)}},
			},
		},
	}
	var stored []string
	d := groupDeps{api: api, ownUsers: func() []string { return []string{"48500000001"} },
		storeChat: func(jid, name string) error { stored = append(stored, jid+"|"+name); return nil }}

	code, resp := post(t, d.handleCreateGroup, "/api/create-group", CreateGroupRequest{
		Name:         "  Wycieczka żółw ",
		Participants: []string{"+48 600 100 200", "48600100300@s.whatsapp.net", "48500000001"},
	})
	if code != http.StatusOK || !resp.Success {
		t.Fatalf("code %d resp %+v", code, resp)
	}
	if len(api.created) != 1 {
		t.Fatalf("CreateGroup calls = %d", len(api.created))
	}
	req := api.created[0]
	if req.Name != "Wycieczka żółw" || len(req.Participants) != 2 || req.Participants[0] != lidAnna || req.Participants[1] != pnBob {
		t.Fatalf("CreateGroup request = %+v", req)
	}
	if len(api.lookups) != 1 || strings.Join(api.lookups[0], ",") != "+48600100200,+48600100300" {
		t.Fatalf("IsOnWhatsApp lookups = %v", api.lookups)
	}
	if resp.GroupJID != groupJID.String() || resp.Name != "Wycieczka żółw" {
		t.Fatalf("group = %s %q", resp.GroupJID, resp.Name)
	}
	if len(resp.Added) != 1 || resp.Added[0].PhoneNumber != "48600100200" || resp.Added[0].LID != "111111111111111" {
		t.Fatalf("added = %+v", resp.Added)
	}
	if len(resp.NotAdded) != 1 || resp.NotAdded[0].ErrorCode != 403 || !resp.NotAdded[0].AddRequest ||
		resp.NotAdded[0].AddRequestExpires == "" || !strings.Contains(resp.NotAdded[0].Note, "add_request") {
		t.Fatalf("not_added = %+v", resp.NotAdded)
	}
	if len(resp.Skipped) != 1 || resp.Skipped[0].Participant != "48500000001" {
		t.Fatalf("skipped = %+v", resp.Skipped)
	}
	if !strings.Contains(resp.Message, "NOT added 1") {
		t.Fatalf("message = %q", resp.Message)
	}
	if len(stored) != 1 || stored[0] != groupJID.String()+"|Wycieczka żółw" {
		t.Fatalf("stored chats = %v", stored)
	}
}

func TestCreateGroupRefusesBeforeWhatsApp(t *testing.T) {
	cases := []struct {
		name      string
		api       *fakeGroupAPI
		req       CreateGroupRequest
		code      int
		inMessage string
		lookups   int
	}{
		{"not registered", &fakeGroupAPI{connected: true, registered: map[string]types.JID{
			"+48600100200": types.NewJID("48600100200", types.DefaultUserServer)}},
			CreateGroupRequest{Name: "Test", Participants: []string{"48600100200", "48600999999"}},
			http.StatusUnprocessableEntity, "not registered on WhatsApp: 48600999999", 1},
		{"invalid entry", &fakeGroupAPI{connected: true},
			CreateGroupRequest{Name: "Test", Participants: []string{"48600100200", "Anna"}},
			http.StatusBadRequest, "invalid participants", 0},
		{"empty list", &fakeGroupAPI{connected: true},
			CreateGroupRequest{Name: "Test"}, http.StatusBadRequest, "participants are required", 0},
		{"only self", &fakeGroupAPI{connected: true},
			CreateGroupRequest{Name: "Test", Participants: []string{"48500000001"}},
			http.StatusBadRequest, "no participants other than this account", 0},
		{"no name", &fakeGroupAPI{connected: true},
			CreateGroupRequest{Name: "  ", Participants: []string{"48600100200"}},
			http.StatusBadRequest, "name is required", 0},
		{"name 26 chars", &fakeGroupAPI{connected: true},
			CreateGroupRequest{Name: strings.Repeat("ż", 26), Participants: []string{"48600100200"}},
			http.StatusBadRequest, "has 26 characters", 0},
		{"not connected", &fakeGroupAPI{connected: false},
			CreateGroupRequest{Name: "Test", Participants: []string{"48600100200"}},
			http.StatusServiceUnavailable, "not connected", 0},
	}
	for _, tc := range cases {
		d := groupDeps{api: tc.api, ownUsers: func() []string { return []string{"48500000001"} }}
		code, resp := post(t, d.handleCreateGroup, "/api/create-group", tc.req)
		if code != tc.code || resp.Success || !strings.Contains(resp.Message, tc.inMessage) ||
			!strings.Contains(resp.Message, "No group was created") {
			t.Errorf("%s: code %d message %q", tc.name, code, resp.Message)
		}
		if len(tc.api.created) != 0 || len(tc.api.lookups) != tc.lookups {
			t.Errorf("%s: CreateGroup calls %d, lookups %d", tc.name, len(tc.api.created), len(tc.api.lookups))
		}
	}
}

func TestCreateGroupNameOf25CharsAccepted(t *testing.T) {
	api := &fakeGroupAPI{connected: true,
		registered: map[string]types.JID{"+48600100200": types.NewJID("48600100200", types.DefaultUserServer)},
		createResp: &types.GroupInfo{JID: types.NewJID("1203", types.GroupServer)}}
	d := groupDeps{api: api}
	code, resp := post(t, d.handleCreateGroup, "/api/create-group",
		CreateGroupRequest{Name: strings.Repeat("ż", 25), Participants: []string{"48600100200"}})
	if code != http.StatusOK || len(api.created) != 1 {
		t.Fatalf("code %d resp %+v", code, resp)
	}
	if resp.Name != strings.Repeat("ż", 25) { // name falls back to the requested one when WhatsApp omits it
		t.Fatalf("name %q", resp.Name)
	}
}

func TestCreateGroupWhatsAppErrors(t *testing.T) {
	cases := []struct {
		err       error
		code      int
		inMessage string
		nothing   bool
	}{
		{fmt.Errorf("wrapped: %w", whatsmeow.ErrIQNotAcceptable), http.StatusBadRequest, "406", true},
		{whatsmeow.ErrIQRateOverLimit, http.StatusTooManyRequests, "try again later", true},
		{context.DeadlineExceeded, http.StatusGatewayTimeout, "MAY have been done", false},
		{whatsmeow.ErrNotConnected, http.StatusServiceUnavailable, "not connected", true},
	}
	for _, tc := range cases {
		api := &fakeGroupAPI{connected: true, createErr: tc.err,
			registered: map[string]types.JID{"+48600100200": types.NewJID("48600100200", types.DefaultUserServer)}}
		d := groupDeps{api: api}
		code, resp := post(t, d.handleCreateGroup, "/api/create-group",
			CreateGroupRequest{Name: "Test", Participants: []string{"48600100200"}})
		if code != tc.code || resp.Success || !strings.Contains(resp.Message, tc.inMessage) ||
			strings.Contains(resp.Message, "No group was created") != tc.nothing {
			t.Errorf("%v: code %d message %q", tc.err, code, resp.Message)
		}
	}
}

func TestAddParticipants(t *testing.T) {
	groupJID := types.NewJID("120363000000000002", types.GroupServer)
	member := types.NewJID("48600100200", types.DefaultUserServer)
	newcomer := types.NewJID("222222222222222", types.HiddenUserServer)
	api := &fakeGroupAPI{
		connected: true,
		registered: map[string]types.JID{
			"+48600100200": member,
			"+48600100400": newcomer,
		},
		groupInfo: &types.GroupInfo{JID: groupJID, GroupName: types.GroupName{Name: "Klasa"},
			Participants: []types.GroupParticipant{{JID: member, PhoneNumber: member}}},
		updateResp: []types.GroupParticipant{{JID: newcomer, LID: newcomer,
			PhoneNumber: types.NewJID("48600100400", types.DefaultUserServer)}},
	}
	d := groupDeps{api: api}
	code, resp := post(t, d.handleAddParticipants, "/api/group-add-participants", AddGroupParticipantsRequest{
		GroupJID: groupJID.String(), Participants: []string{"48600100200", "+48600100400"}})
	if code != http.StatusOK || !resp.Success {
		t.Fatalf("code %d resp %+v", code, resp)
	}
	if len(api.updated) != 1 || len(api.updated[0]) != 1 || api.updated[0][0] != newcomer || api.updateGroup != groupJID {
		t.Fatalf("UpdateGroupParticipants = %v on %s", api.updated, api.updateGroup)
	}
	if len(resp.Added) != 1 || resp.Added[0].Participant != "+48600100400" ||
		len(resp.Skipped) != 1 || resp.Skipped[0].Note != "already in the group" || resp.Name != "Klasa" {
		t.Fatalf("resp = %+v", resp)
	}

	// Everybody already a member: no change sent.
	api.updated = nil
	code, resp = post(t, d.handleAddParticipants, "/api/group-add-participants", AddGroupParticipantsRequest{
		GroupJID: groupJID.String(), Participants: []string{"48600100200"}})
	if code != http.StatusOK || len(api.updated) != 0 || !strings.Contains(resp.Message, "already") {
		t.Fatalf("code %d resp %+v updated %v", code, resp, api.updated)
	}
}

func TestAddParticipantsRefusals(t *testing.T) {
	reg := map[string]types.JID{"+48600100200": types.NewJID("48600100200", types.DefaultUserServer)}
	cases := []struct {
		name      string
		api       *fakeGroupAPI
		group     string
		code      int
		inMessage string
	}{
		{"person JID as group", &fakeGroupAPI{connected: true, registered: reg}, "48600100200@s.whatsapp.net",
			http.StatusBadRequest, "must be a group JID"},
		{"group not readable", &fakeGroupAPI{connected: true, registered: reg, groupErr: whatsmeow.ErrIQNotFound},
			"120363000000000002@g.us", http.StatusNotFound, "does not know this group"},
		{"forbidden", &fakeGroupAPI{connected: true, registered: reg, groupInfo: &types.GroupInfo{},
			updateErr: whatsmeow.ErrIQForbidden}, "120363000000000002@g.us", http.StatusForbidden, "admin"},
	}
	for _, tc := range cases {
		d := groupDeps{api: tc.api}
		code, resp := post(t, d.handleAddParticipants, "/api/group-add-participants",
			AddGroupParticipantsRequest{GroupJID: tc.group, Participants: []string{"48600100200"}})
		if code != tc.code || resp.Success || !strings.Contains(resp.Message, tc.inMessage) ||
			!strings.Contains(resp.Message, "Nobody was added") {
			t.Errorf("%s: code %d message %q", tc.name, code, resp.Message)
		}
	}
}

// The endpoints are registered in the real REST mux behind the same auth as the
// others (Host allow-list + bearer token).
func TestGroupRoutesRequireAuth(t *testing.T) {
	mux := newRESTMux(nil, nil, 18080, "secret-token", nil)
	for _, path := range []string{"/api/create-group", "/api/group-add-participants"} {
		send := func(host, auth string) int {
			req := httptest.NewRequest(http.MethodPost, path, strings.NewReader("not json"))
			req.Host = host
			if auth != "" {
				req.Header.Set("Authorization", auth)
			}
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			return rec.Code
		}
		if c := send("127.0.0.1:18080", ""); c != http.StatusUnauthorized {
			t.Errorf("%s without token: %d", path, c)
		}
		if c := send("127.0.0.1:18080", "Bearer wrong-token!"); c != http.StatusUnauthorized {
			t.Errorf("%s wrong token: %d", path, c)
		}
		if c := send("evil.example:18080", "Bearer secret-token"); c != http.StatusForbidden {
			t.Errorf("%s foreign host: %d", path, c)
		}
		// Authorized: reaches the handler, which rejects the body.
		if c := send("localhost:18080", "Bearer secret-token"); c != http.StatusBadRequest {
			t.Errorf("%s authorized bad body: %d", path, c)
		}
	}
}

// A real whatsmeow client (fresh store, never connected) satisfies groupAPI and
// gets a readable 503 instead of a crash.
func TestCreateGroupWithUnconnectedRealClient(t *testing.T) {
	ctx := context.Background()
	db := filepath.Join(t.TempDir(), "whatsapp.db")
	container, err := sqlstore.New(ctx, "sqlite3", "file:"+db+"?_foreign_keys=on", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer container.Close()
	client := whatsmeow.NewClient(container.NewDevice(), nil)
	d := clientGroupDeps(client, nil)
	code, resp := post(t, d.handleCreateGroup, "/api/create-group",
		CreateGroupRequest{Name: "Test", Participants: []string{"48600100200"}})
	if code != http.StatusServiceUnavailable || !strings.Contains(resp.Message, "not connected") {
		t.Fatalf("code %d resp %+v", code, resp)
	}
}
