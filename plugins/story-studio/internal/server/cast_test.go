package server_test

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func TestCastBoundaries(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	c, err := st.SaveCharacter(model.CharacterCard{Name: "林舟", Personality: "原性格", FirstMes: "私有开场", SystemPrompt: "私有指令"})
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "甲"})
	if err != nil {
		t.Fatal(err)
	}
	fake := &fakeLLM{chunks: []string{"总纲"}}
	h := server.New(service.New(st, fake), server.Options{}).Handler()
	call := func(method, path string, data any, code int) map[string]any {
		t.Helper()
		b, _ := json.Marshal(data)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, "/api/"+path, strings.NewReader(string(b))))
		if w.Code != code {
			t.Fatalf("%s expected %d got %d: %s", path, code, w.Code, w.Body.String())
		}
		var out map[string]any
		json.Unmarshal(w.Body.Bytes(), &out)
		return out
	}
	base := "novels/" + p.ID + "/"
	preview := func(kind, mode string) map[string]any {
		d, _ := st.GetNovel(p.ID)
		return call("POST", base+"preview", map[string]any{"kind": kind, "mode": mode, "source_id": c.ID, "revision": d.Project.Revision}, 200)
	}
	apply := func(v map[string]any, code int) {
		t.Helper()
		if v["token"] == "" {
			t.Fatal("no candidate")
		}
		call("POST", base+"apply", map[string]any{"token": v["token"]}, code)
	}
	apply(preview("cast", "pinned"), 200)
	c.Personality = "新性格"
	c, err = st.SaveCharacter(c)
	if err != nil {
		t.Fatal(err)
	}
	preview("outline", "")
	b, _ := json.Marshal(fake.lastMsgs)
	if !strings.Contains(string(b), "原性格") || strings.Contains(string(b), "私有") || strings.Contains(string(b), "新性格") {
		t.Fatal("pinned projection")
	}
	apply(preview("cast", "linked"), 200)
	old := preview("outline", "")
	b, _ = json.Marshal(fake.lastMsgs)
	if !strings.Contains(string(b), "新性格") {
		t.Fatal("linked projection")
	}
	c.Personality = "变化"
	c, err = st.SaveCharacter(c)
	if err != nil {
		t.Fatal(err)
	}
	apply(old, 409)
	call("DELETE", "characters/"+c.ID, nil, 409)
	d, _ := st.GetNovel(p.ID)
	d.Project.CharacterIDs = nil
	call("PUT", base+"draft", d, 409)
	apply(preview("cast", "pinned"), 200)
	call("DELETE", "characters/"+c.ID, nil, 200)
	preview("outline", "")
	b, _ = json.Marshal(fake.lastMsgs)
	if !strings.Contains(string(b), "变化") {
		t.Fatal("lost snapshot")
	}
}

func TestFixedRPAndBranch(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	world, err := st.SaveWorld(model.WorldBible{Name: "港口", GlobalRules: "原规则"})
	if err != nil {
		t.Fatal(err)
	}
	c, err := st.SaveCharacter(model.CharacterCard{Name: "旧角色", FirstMes: "开场"})
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &fakeLLM{})
	create := func(pin bool) model.RPSessionDetail {
		session, err := svc.CreateRPSession(model.RPSession{CharacterIDs: []string{c.ID}, WorldID: world.ID, Pinned: pin})
		if err != nil {
			t.Fatal(err)
		}
		return session
	}
	fixed, linked := create(true), create(false)
	branch, err := svc.BranchRPSession(linked.Session.ID, linked.Turns[0].ID, "分支")
	if err != nil {
		t.Fatal(err)
	}
	c.Name = "新版"
	if _, err = st.SaveCharacter(c); err != nil {
		t.Fatal(err)
	}
	if _, err = st.SaveCharacter(c); err == nil {
		t.Fatal("stale card")
	}
	if err = st.DeleteWorld(world.ID); err == nil {
		t.Fatal("active world deleted")
	}
	if err = st.DeleteRPSession(linked.Session.ID); err != nil {
		t.Fatal(err)
	}
	if err = st.DeleteWorld(world.ID); err != nil {
		t.Fatal(err)
	}
	if err = st.DeleteCharacter(c.ID); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{fixed.Session.ID, branch.Session.ID} {
		d, err := st.GetRPSession(id)
		if err != nil || !d.Session.Pinned || d.Session.FixedCharacters[0].Name != "旧角色" || d.Session.FixedWorld.GlobalRules != "原规则" {
			t.Fatal("snapshot lost")
		}
	}
}
