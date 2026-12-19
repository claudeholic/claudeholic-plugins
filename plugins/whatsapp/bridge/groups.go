package main

// Group management endpoints (plugin 0.3.0): POST /api/create-group and
// POST /api/group-add-participants. Both sit behind withAuth like every other
// endpoint (registered from newRESTMux).
//
// Creating a group or adding people is visible to others at once (they get a
// notification) and cannot be taken back, so the handlers are strict: every
// participant is validated and checked with WhatsApp first, and if any of them
// is invalid or not registered on WhatsApp nothing is created or changed.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

// maxGroupNameRunes: whatsmeow documents (ReqCreateGroup.Name) that group names
// are limited to 25 characters and that a longer one causes a 406 not-acceptable.
const maxGroupNameRunes = 25

// groupCallTimeout bounds a whole request to WhatsApp (number check + create / add).
// It stays below the REST server's WriteTimeout (60 s), so the answer - also
// "no answer from WhatsApp" - still reaches the caller.
var groupCallTimeout = 45 * time.Second

// groupAPI is the part of *whatsmeow.Client the group handlers use (an interface
// so the handlers can be tested without a WhatsApp connection).
type groupAPI interface {
	IsConnected() bool
	IsOnWhatsApp(ctx context.Context, phones []string) ([]types.IsOnWhatsAppResponse, error)
	CreateGroup(ctx context.Context, req whatsmeow.ReqCreateGroup) (*types.GroupInfo, error)
	UpdateGroupParticipants(ctx context.Context, jid types.JID, changes []types.JID, action whatsmeow.ParticipantChange) ([]types.GroupParticipant, error)
	GetGroupInfo(ctx context.Context, jid types.JID) (*types.GroupInfo, error)
}

// groupDeps carries the handlers' dependencies.
type groupDeps struct {
	api       groupAPI
	ownUsers  func() []string              // user parts of this account's phone JID and LID
	storeChat func(jid, name string) error // records a new group in messages.db (may be nil)
}

// CreateGroupRequest is the body of POST /api/create-group.
type CreateGroupRequest struct {
	Name         string   `json:"name"`
	Participants []string `json:"participants"`
}

// AddGroupParticipantsRequest is the body of POST /api/group-add-participants.
type AddGroupParticipantsRequest struct {
	GroupJID     string   `json:"group_jid"`
	Participants []string `json:"participants"`
}

// participantRef is one requested participant after validation.
type participantRef struct {
	Input string    // as given by the caller
	Phone string    // digits, for phone numbers and @s.whatsapp.net JIDs
	JID   types.JID // set for @lid input, and after the WhatsApp lookup for phone numbers
}

func (p participantRef) key() string {
	if p.Phone != "" {
		return "pn:" + p.Phone
	}
	return "lid:" + p.JID.User
}

// ParticipantResult describes the outcome for one requested participant.
type ParticipantResult struct {
	Participant       string `json:"participant"`
	JID               string `json:"jid,omitempty"`
	PhoneNumber       string `json:"phone_number,omitempty"`
	LID               string `json:"lid,omitempty"`
	Added             bool   `json:"added"`
	ErrorCode         int    `json:"error_code,omitempty"`
	AddRequest        bool   `json:"add_request,omitempty"`
	AddRequestExpires string `json:"add_request_expires,omitempty"`
	Note              string `json:"note,omitempty"`
}

// GroupResponse is the JSON answer of both endpoints.
type GroupResponse struct {
	Success       bool                `json:"success"`
	Message       string              `json:"message"`
	GroupJID      string              `json:"group_jid,omitempty"`
	Name          string              `json:"name,omitempty"`
	Added         []ParticipantResult `json:"added,omitempty"`
	NotAdded      []ParticipantResult `json:"not_added,omitempty"`
	Skipped       []ParticipantResult `json:"skipped,omitempty"`
	Invalid       []string            `json:"invalid,omitempty"`
	NotRegistered []string            `json:"not_registered,omitempty"`
}

func digitsOnly(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// parseParticipant validates one entry: a phone number with country code (digits;
// "+", spaces, dashes, dots and parentheses are ignored), a phone JID
// (<digits>@s.whatsapp.net) or a LID JID (<digits>@lid).
func parseParticipant(raw string) (participantRef, error) {
	in := strings.TrimSpace(raw)
	if in == "" {
		return participantRef{}, errors.New("empty entry")
	}
	if strings.Contains(in, "@") {
		jid, err := types.ParseJID(in)
		if err != nil {
			return participantRef{}, fmt.Errorf("not a valid JID (%v)", err)
		}
		jid = jid.ToNonAD()
		if jid.User == "" || digitsOnly(jid.User) != jid.User {
			return participantRef{}, errors.New("the part before @ must be digits")
		}
		switch jid.Server {
		case types.DefaultUserServer:
			return phoneRef(in, jid.User)
		case types.HiddenUserServer:
			return participantRef{Input: in, JID: jid}, nil
		case types.GroupServer:
			return participantRef{}, errors.New("this is a group JID, not a person")
		default:
			return participantRef{}, fmt.Errorf("unsupported JID server %q (use <number>@s.whatsapp.net or <id>@lid)", jid.Server)
		}
	}
	for _, r := range in {
		if !(r >= '0' && r <= '9') && !strings.ContainsRune("+ -().", r) {
			return participantRef{}, errors.New("a phone number may contain only digits (and + - ( ) . spaces)")
		}
	}
	return phoneRef(in, digitsOnly(in))
}

func phoneRef(in, digits string) (participantRef, error) {
	if strings.HasPrefix(digits, "0") {
		return participantRef{}, errors.New("the number must start with the country code (e.g. 48...), not with 0")
	}
	// E.164: at most 15 digits including the country code.
	if len(digits) < 7 || len(digits) > 15 {
		return participantRef{}, fmt.Errorf("%d digits - a phone number with country code has 7 to 15", len(digits))
	}
	return participantRef{Input: in, Phone: digits}, nil
}

// parseParticipants validates and de-duplicates the list; entries for this
// account itself are returned separately (WhatsApp adds the creator implicitly).
func parseParticipants(raw []string, own []string) (refs []participantRef, self []string, invalid []string) {
	ownSet := make(map[string]bool, len(own))
	for _, u := range own {
		if u != "" {
			ownSet[u] = true
		}
	}
	seen := make(map[string]bool)
	for _, r := range raw {
		ref, err := parseParticipant(r)
		if err != nil {
			invalid = append(invalid, fmt.Sprintf("%q: %v", strings.TrimSpace(r), err))
			continue
		}
		if ownSet[ref.Phone] || (ref.Phone == "" && ownSet[ref.JID.User]) {
			self = append(self, ref.Input)
			continue
		}
		if seen[ref.key()] {
			continue
		}
		seen[ref.key()] = true
		refs = append(refs, ref)
	}
	return refs, self, invalid
}

// resolveOnWhatsApp checks every phone number with WhatsApp and fills ref.JID
// with the account's canonical JID. Returns the inputs that are not registered.
func resolveOnWhatsApp(ctx context.Context, api groupAPI, refs []participantRef) ([]string, error) {
	var phones []string
	for _, r := range refs {
		if r.Phone != "" {
			phones = append(phones, "+"+r.Phone)
		}
	}
	if len(phones) == 0 {
		return nil, nil
	}
	resp, err := api.IsOnWhatsApp(ctx, phones)
	if err != nil {
		return nil, err
	}
	found := make(map[string]types.IsOnWhatsAppResponse, len(resp))
	for _, x := range resp {
		if q := digitsOnly(x.Query); q != "" {
			found[q] = x
		}
		if !x.PhoneNumber.IsEmpty() {
			if _, dup := found[x.PhoneNumber.User]; !dup {
				found[x.PhoneNumber.User] = x
			}
		}
	}
	var notRegistered []string
	for i := range refs {
		r := &refs[i]
		if r.Phone == "" {
			continue
		}
		x, ok := found[r.Phone]
		if !ok || !x.IsIn {
			notRegistered = append(notRegistered, r.Input)
			continue
		}
		r.JID = x.JID.ToNonAD()
		if r.JID.IsEmpty() {
			r.JID = types.NewJID(r.Phone, types.DefaultUserServer)
		}
	}
	return notRegistered, nil
}

// matchesRef: whether a participant entry from WhatsApp is the requested person.
func matchesRef(p types.GroupParticipant, r participantRef) bool {
	users := []string{p.JID.User, p.PhoneNumber.User, p.LID.User}
	for _, u := range users {
		if u == "" {
			continue
		}
		if (r.Phone != "" && u == r.Phone) || (!r.JID.IsEmpty() && u == r.JID.User) {
			return true
		}
	}
	return false
}

func participantResult(r participantRef, p *types.GroupParticipant) ParticipantResult {
	res := ParticipantResult{Participant: r.Input}
	if p == nil {
		if !r.JID.IsEmpty() {
			res.JID = r.JID.String()
		}
		res.PhoneNumber = r.Phone
		return res
	}
	res.JID = p.JID.String()
	if !p.PhoneNumber.IsEmpty() {
		res.PhoneNumber = p.PhoneNumber.User
	} else {
		res.PhoneNumber = r.Phone
	}
	if !p.LID.IsEmpty() {
		res.LID = p.LID.User
	}
	res.Added = p.Error == 0
	res.ErrorCode = p.Error
	if p.AddRequest != nil {
		res.AddRequest = true
		if !p.AddRequest.Expiration.IsZero() {
			res.AddRequestExpires = p.AddRequest.Expiration.UTC().Format(time.RFC3339)
		}
	}
	return res
}

// splitResults pairs the requested participants with WhatsApp's answer.
func splitResults(refs []participantRef, got []types.GroupParticipant) (added, notAdded []ParticipantResult) {
	for _, r := range refs {
		var match *types.GroupParticipant
		for i := range got {
			if matchesRef(got[i], r) {
				match = &got[i]
				break
			}
		}
		res := participantResult(r, match)
		switch {
		case match == nil:
			res.Note = "not in WhatsApp's answer - status unknown; check with get_chat / list_messages"
			notAdded = append(notAdded, res)
		case res.Added:
			added = append(added, res)
		default:
			res.Note = fmt.Sprintf("WhatsApp did not add this person (error code %d)", res.ErrorCode)
			if res.AddRequest {
				res.Note += "; WhatsApp returned an add_request (invitation code) for this person - they are not in the group, and the plugin sends no invitations"
			}
			notAdded = append(notAdded, res)
		}
	}
	return added, notAdded
}

// describeGroupError turns a whatsmeow error into an HTTP status and a readable sentence.
// A timeout is the only case in which the action may have happened anyway.
func describeGroupError(action string, err error) (status int, msg string) {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return http.StatusGatewayTimeout, fmt.Sprintf("no answer from WhatsApp within %s while trying to %s. "+
			"It MAY have been done anyway - check list_chats / get_chat before trying again; do not retry blindly.",
			groupCallTimeout, action)
	case errors.Is(err, whatsmeow.ErrNotConnected), errors.Is(err, whatsmeow.ErrNotLoggedIn):
		return http.StatusServiceUnavailable, fmt.Sprintf("cannot %s: the bridge is not connected to WhatsApp (%v)", action, err)
	case errors.Is(err, whatsmeow.ErrIQNotAcceptable):
		return http.StatusBadRequest, fmt.Sprintf("WhatsApp rejected the request to %s (406 not-acceptable; whatsmeow documents this "+
			"for group names longer than %d characters): %v", action, maxGroupNameRunes, err)
	case errors.Is(err, whatsmeow.ErrIQForbidden), errors.Is(err, whatsmeow.ErrIQNotAuthorized):
		return http.StatusForbidden, fmt.Sprintf("WhatsApp refused to %s (%v) - check that this account is a member "+
			"(and, for adding people, an admin) of the group", action, err)
	case errors.Is(err, whatsmeow.ErrIQNotFound), errors.Is(err, whatsmeow.ErrIQGone):
		return http.StatusNotFound, fmt.Sprintf("cannot %s: WhatsApp does not know this group or this account is no longer in it (%v)", action, err)
	case errors.Is(err, whatsmeow.ErrIQRateOverLimit), errors.Is(err, whatsmeow.ErrIQResourceLimit):
		return http.StatusTooManyRequests, fmt.Sprintf("WhatsApp refused to %s: limit reached (%v) - try again later", action, err)
	default:
		return http.StatusBadGateway, fmt.Sprintf("failed to %s: %v", action, err)
	}
}

func writeGroupJSON(w http.ResponseWriter, status int, resp GroupResponse) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(resp)
}

func failGroup(w http.ResponseWriter, status int, msg string) {
	writeGroupJSON(w, status, GroupResponse{Success: false, Message: msg})
}

// prepareParticipants validates the list and checks it with WhatsApp. On failure
// it has already written the error answer and returns ok=false.
func (d groupDeps) prepareParticipants(w http.ResponseWriter, ctx context.Context, raw []string, nothingDone string) ([]participantRef, []string, bool) {
	if len(raw) == 0 {
		failGroup(w, http.StatusBadRequest, "participants are required (phone numbers with country code or JIDs). "+nothingDone)
		return nil, nil, false
	}
	var own []string
	if d.ownUsers != nil {
		own = d.ownUsers()
	}
	refs, self, invalid := parseParticipants(raw, own)
	if len(invalid) > 0 {
		writeGroupJSON(w, http.StatusBadRequest, GroupResponse{
			Message: "invalid participants: " + strings.Join(invalid, "; ") + ". " + nothingDone,
			Invalid: invalid,
		})
		return nil, nil, false
	}
	if len(refs) == 0 {
		failGroup(w, http.StatusBadRequest, "no participants other than this account itself. "+nothingDone)
		return nil, nil, false
	}
	if !d.api.IsConnected() {
		failGroup(w, http.StatusServiceUnavailable, "the bridge is not connected to WhatsApp. "+nothingDone)
		return nil, nil, false
	}
	notRegistered, err := resolveOnWhatsApp(ctx, d.api, refs)
	if err != nil {
		_, msg := describeGroupError("check the numbers with WhatsApp", err)
		failGroup(w, http.StatusBadGateway, msg+". "+nothingDone)
		return nil, nil, false
	}
	if len(notRegistered) > 0 {
		writeGroupJSON(w, http.StatusUnprocessableEntity, GroupResponse{
			Message:       "not registered on WhatsApp: " + strings.Join(notRegistered, ", ") + ". " + nothingDone,
			NotRegistered: notRegistered,
		})
		return nil, nil, false
	}
	return refs, self, true
}

func selfSkipped(self []string) []ParticipantResult {
	var out []ParticipantResult
	for _, s := range self {
		out = append(out, ParticipantResult{Participant: s, Note: "this account itself - WhatsApp includes it automatically"})
	}
	return out
}

func summary(prefix string, added, notAdded []ParticipantResult) string {
	msg := fmt.Sprintf("%s; added %d", prefix, len(added))
	if len(notAdded) > 0 {
		var who []string
		for _, r := range notAdded {
			who = append(who, r.Participant)
		}
		msg += fmt.Sprintf(", NOT added %d (%s) - see not_added", len(notAdded), strings.Join(who, ", "))
	}
	return msg
}

func (d groupDeps) handleCreateGroup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	const nothingDone = "No group was created."
	var req CreateGroupRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		failGroup(w, http.StatusBadRequest, "invalid request format: "+err.Error())
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		failGroup(w, http.StatusBadRequest, "name is required. "+nothingDone)
		return
	}
	if n := utf8.RuneCountInString(name); n > maxGroupNameRunes {
		failGroup(w, http.StatusBadRequest, fmt.Sprintf("the group name has %d characters; WhatsApp allows at most %d. %s",
			n, maxGroupNameRunes, nothingDone))
		return
	}
	fmt.Printf("→ /api/create-group participants=%d\n", len(req.Participants))
	ctx, cancel := context.WithTimeout(r.Context(), groupCallTimeout)
	defer cancel()
	refs, self, ok := d.prepareParticipants(w, ctx, req.Participants, nothingDone)
	if !ok {
		return
	}
	jids := make([]types.JID, len(refs))
	for i, ref := range refs {
		jids[i] = ref.JID
	}
	info, err := d.api.CreateGroup(ctx, whatsmeow.ReqCreateGroup{Name: name, Participants: jids})
	if err != nil {
		status, msg := describeGroupError("create the group", err)
		if status != http.StatusGatewayTimeout {
			msg += ". " + nothingDone
		}
		fmt.Printf("← /api/create-group error=%v\n", err)
		failGroup(w, status, msg)
		return
	}
	groupJID := info.JID.String()
	groupName := info.Name
	if groupName == "" {
		groupName = name
	}
	if d.storeChat != nil {
		if err := d.storeChat(groupJID, groupName); err != nil {
			fmt.Printf("Warning: failed to store new group %s: %v\n", groupJID, err)
		}
	}
	added, notAdded := splitResults(refs, info.Participants)
	fmt.Printf("← /api/create-group jid=%s added=%d not_added=%d\n", groupJID, len(added), len(notAdded))
	writeGroupJSON(w, http.StatusOK, GroupResponse{
		Success:  true,
		Message:  summary(fmt.Sprintf("group %q created (%s)", groupName, groupJID), added, notAdded),
		GroupJID: groupJID,
		Name:     groupName,
		Added:    added,
		NotAdded: notAdded,
		Skipped:  selfSkipped(self),
	})
}

func (d groupDeps) handleAddParticipants(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	const nothingDone = "Nobody was added."
	var req AddGroupParticipantsRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		failGroup(w, http.StatusBadRequest, "invalid request format: "+err.Error())
		return
	}
	groupJID, err := types.ParseJID(strings.TrimSpace(req.GroupJID))
	if err != nil || groupJID.Server != types.GroupServer || groupJID.User == "" {
		failGroup(w, http.StatusBadRequest, fmt.Sprintf("group_jid must be a group JID ending in @g.us, got %q. %s",
			req.GroupJID, nothingDone))
		return
	}
	fmt.Printf("→ /api/group-add-participants group=%s participants=%d\n", groupJID, len(req.Participants))
	ctx, cancel := context.WithTimeout(r.Context(), groupCallTimeout)
	defer cancel()
	refs, self, ok := d.prepareParticipants(w, ctx, req.Participants, nothingDone)
	if !ok {
		return
	}
	info, err := d.api.GetGroupInfo(ctx, groupJID)
	if err != nil {
		status, msg := describeGroupError("read the group", err)
		failGroup(w, status, msg+". "+nothingDone)
		return
	}
	// People already in the group are not sent again.
	var toAdd []participantRef
	var skipped []ParticipantResult
	for _, ref := range refs {
		var member *types.GroupParticipant
		for i := range info.Participants {
			if matchesRef(info.Participants[i], ref) {
				member = &info.Participants[i]
				break
			}
		}
		if member != nil {
			res := participantResult(ref, member)
			res.Added = false
			res.ErrorCode = 0
			res.Note = "already in the group"
			skipped = append(skipped, res)
			continue
		}
		toAdd = append(toAdd, ref)
	}
	skipped = append(skipped, selfSkipped(self)...)
	if len(toAdd) == 0 {
		writeGroupJSON(w, http.StatusOK, GroupResponse{
			Success: true, Message: "everyone is already in the group; nothing to do",
			GroupJID: groupJID.String(), Name: info.Name, Skipped: skipped,
		})
		return
	}
	jids := make([]types.JID, len(toAdd))
	for i, ref := range toAdd {
		jids[i] = ref.JID
	}
	got, err := d.api.UpdateGroupParticipants(ctx, groupJID, jids, whatsmeow.ParticipantChangeAdd)
	if err != nil {
		status, msg := describeGroupError("add participants", err)
		if status != http.StatusGatewayTimeout {
			msg += ". " + nothingDone
		}
		fmt.Printf("← /api/group-add-participants error=%v\n", err)
		failGroup(w, status, msg)
		return
	}
	added, notAdded := splitResults(toAdd, got)
	fmt.Printf("← /api/group-add-participants group=%s added=%d not_added=%d\n", groupJID, len(added), len(notAdded))
	writeGroupJSON(w, http.StatusOK, GroupResponse{
		Success:  true,
		Message:  summary(fmt.Sprintf("group %q (%s)", info.Name, groupJID), added, notAdded),
		GroupJID: groupJID.String(),
		Name:     info.Name,
		Added:    added,
		NotAdded: notAdded,
		Skipped:  skipped,
	})
}

// registerGroupRoutes adds the group endpoints to the REST mux, behind auth.
func registerGroupRoutes(mux *http.ServeMux, auth func(http.HandlerFunc) http.HandlerFunc, d groupDeps) {
	mux.HandleFunc("/api/create-group", auth(d.handleCreateGroup))
	mux.HandleFunc("/api/group-add-participants", auth(d.handleAddParticipants))
}

// clientGroupDeps builds the dependencies from the real client and store.
func clientGroupDeps(client *whatsmeow.Client, messageStore *MessageStore) groupDeps {
	d := groupDeps{api: client}
	d.ownUsers = func() []string {
		var own []string
		if client.Store != nil {
			if client.Store.ID != nil {
				own = append(own, client.Store.ID.User)
			}
			if !client.Store.LID.IsEmpty() {
				own = append(own, client.Store.LID.User)
			}
		}
		return own
	}
	if messageStore != nil {
		d.storeChat = func(jid, name string) error { return messageStore.StoreChat(jid, name, time.Now()) }
	}
	return d
}
