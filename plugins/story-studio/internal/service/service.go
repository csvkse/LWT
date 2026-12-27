package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	storyctx "linuxwebtool.local/story-studio/internal/context"
	"linuxwebtool.local/story-studio/internal/engine"
	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
	"linuxwebtool.local/story-studio/internal/tts"
)

// LLMStreamer is the narrow interface for upstream streaming completions.
type LLMStreamer interface {
	StreamChat(ctx context.Context, opts llm.RequestOptions, onDelta func(chunk string) error) (string, error)
}

// Service coordinates StoryBible, Roleplay, and Novel workflows.
type Service struct {
	Store *store.Store
	LLM   LLMStreamer
	TTS   *tts.Client
}

// New constructs a Service with the given store and LLM client.
func New(st *store.Store, client LLMStreamer) *Service {
	if client == nil {
		client = llm.NewClient()
	}
	return &Service{Store: st, LLM: client, TTS: tts.NewClient("")}
}

func (s *Service) ListModels(ctx context.Context, baseURL, apiKey string) ([]string, error) {
	if cl, ok := s.LLM.(*llm.Client); ok {
		return cl.ListModels(ctx, baseURL, apiKey)
	}
	return llm.NewClient().ListModels(ctx, baseURL, apiKey)
}

func (s *Service) llmOpts(msgs []llm.Message) (llm.RequestOptions, model.Settings, error) {
	cfg, err := s.Store.GetSettings()
	if err != nil {
		return llm.RequestOptions{}, model.Settings{}, err
	}
	key, _ := s.Store.GetAPIKey()
	return llm.RequestOptions{
		BaseURL:           cfg.BaseURL,
		APIKey:            key,
		Model:             cfg.Model,
		Temperature:       cfg.Temperature,
		TopP:              cfg.TopP,
		MinP:              cfg.MinP,
		RepetitionPenalty: cfg.RepetitionPenalty,
		MaxOutputTokens:   cfg.MaxOutputTokens,
		Messages:          msgs,
	}, cfg, nil
}

func (s *Service) fallbackOpts(base llm.RequestOptions, cfg model.Settings) (llm.RequestOptions, bool) {
	fbModel := strings.TrimSpace(cfg.FallbackModel)
	fbURL := strings.TrimSpace(cfg.FallbackBaseURL)
	if fbModel == "" && fbURL == "" {
		return llm.RequestOptions{}, false
	}
	out := base
	if fbURL != "" {
		out.BaseURL = fbURL
		if fbKey, err := s.Store.GetFallbackAPIKey(); err == nil && strings.TrimSpace(fbKey) != "" {
			out.APIKey = fbKey
		} else if !strings.EqualFold(fbURL, cfg.BaseURL) {
			// Different provider without a dedicated fallback key: avoid leaking primary key.
			out.APIKey = ""
		}
	}
	if fbModel != "" {
		out.Model = fbModel
	}
	if strings.EqualFold(out.BaseURL, base.BaseURL) && out.Model == base.Model {
		return llm.RequestOptions{}, false
	}
	return out, true
}

// --- Settings ---

func (s *Service) UpdateSettings(in model.Settings) (model.Settings, error) {
	if _, err := llm.ValidateBaseURL(in.BaseURL, false); err != nil {
		return model.Settings{}, err
	}
	if strings.TrimSpace(in.FallbackBaseURL) != "" {
		if _, err := llm.ValidateBaseURL(in.FallbackBaseURL, false); err != nil {
			return model.Settings{}, fmt.Errorf("invalid fallback_base_url: %w", err)
		}
	}
	if in.Model == "" {
		in.Model = "default"
	}
	if in.MaxOutputTokens <= 0 {
		in.MaxOutputTokens = 2048
	}
	if in.ContextWindow <= 0 {
		in.ContextWindow = 32768
	}
	if in.SummaryTrigger <= 0 {
		in.SummaryTrigger = 12
	}
	return s.Store.SaveSettings(in)
}

// --- Character Card V2 Import / Export ---

func (s *Service) ImportCardV2(v2 model.SillyTavernCardV2, worldID string) (model.CharacterCard, error) {
	name := strings.TrimSpace(v2.Data.Name)
	if name == "" {
		return model.CharacterCard{}, errors.New("card data.name is required")
	}
	card := model.CharacterCard{
		WorldID:      worldID,
		Name:         name,
		Description:  v2.Data.Description,
		Personality:  v2.Data.Personality,
		Scenario:     v2.Data.Scenario,
		FirstMes:     v2.Data.FirstMes,
		MesExample:   v2.Data.MesExample,
		SystemPrompt: v2.Data.SystemPrompt,
		Tags:         v2.Data.Tags,
		CreatorNotes: v2.Data.CreatorNotes,
	}
	return s.Store.SaveCharacter(card)
}

func (s *Service) ExportCardV2(charID string) (model.SillyTavernCardV2, error) {
	c, err := s.Store.GetCharacter(charID)
	if err != nil {
		return model.SillyTavernCardV2{}, err
	}
	return model.SillyTavernCardV2{
		Spec:        "chara_card_v2",
		SpecVersion: "2.0",
		Data: model.SillyTavernCardV2Data{
			Name:         c.Name,
			Description:  c.Description,
			Personality:  c.Personality,
			Scenario:     c.Scenario,
			FirstMes:     c.FirstMes,
			MesExample:   c.MesExample,
			SystemPrompt: c.SystemPrompt,
			CreatorNotes: c.CreatorNotes,
			Tags:         c.Tags,
		},
	}, nil
}

func (s *Service) ImportCardV2PNG(pngBytes []byte, worldID string) (model.CharacterCard, error) {
	v2, err := ParseCardV2PNG(pngBytes)
	if err != nil {
		return model.CharacterCard{}, err
	}
	return s.ImportCardV2(v2, worldID)
}

var enrichPresetPrompts = map[string]string{
	"vivid_daily": "【活人感与烟火气】着重刻画真实生活小习惯、随性口癖、接地气的日常细节与自然反应，彻底去除舞台剧腔与 AI 模板套话。",
	"charm":       "【妩媚撩人 / 女性魅力】放大角色的风情与吸引力，细化衣着线条、发丝/指尖/眼神等体态魅力、声线尾音与俏皮调侃，融入适度带点“土味/油腻”但不尴尬的撩人情话、轻快撒娇与欲擒故纵的拉扯感。",
	"contrast":    "【反差萌与内心软肋】强化表面形象与私下状态的反差（如外冷内热、嘴硬心软），设计 1~2 个鲜活的隐藏软肋、私密小癖好或专属物件。",
	"tension":     "【细腻情感与慢镜头张力】注重眼神停顿、潜台词与克制递进的情绪变化，细化开心、吃醋、试探、心动、戒备时的细微神态与动作层次。",
	"wuxia":       "【古风江湖 / 典雅韵味】措辞典雅含蓄，补充衣袂佩饰、门派/江湖阅历与独有风骨，兼具古韵意境与鲜活人情味。",
	"mystery":     "【悬疑暗线与秘密伏笔】为角色埋设隐秘过往、未解执念或双重身份线索，对话中带有若有似无的试探与留白。",
}

// EnrichCharacter uses LLM to deeply expand a character card while preserving existing traits.
func (s *Service) EnrichCharacter(ctx context.Context, charID string, presets []string, customInstruction string) (model.CharacterCard, error) {
	c, err := s.Store.GetCharacter(charID)
	if err != nil {
		return model.CharacterCard{}, err
	}
	var styleDirs []string
	for _, p := range presets {
		if desc, ok := enrichPresetPrompts[strings.ToLower(strings.TrimSpace(p))]; ok {
			styleDirs = append(styleDirs, desc)
		}
	}
	var sys strings.Builder
	sys.WriteString("你是顶级角色扮演人设设计师。请在**完全保留角色已有设定、职业与核心元素**的前提下，将其深度扩充为极具活人感、独特魅力、反差感与长期可玩性的立体角色卡。\n")
	if len(styleDirs) > 0 {
		sys.WriteString("本次丰满重点融合以下提示词维度：\n")
		for _, d := range styleDirs {
			sys.WriteString("- " + d + "\n")
		}
	}
	if strings.TrimSpace(customInstruction) != "" {
		sys.WriteString("用户额外补充要求：" + strings.TrimSpace(customInstruction) + "\n")
	}
	sys.WriteString(`严格只输出合法 JSON，不要包含 Markdown 代码块。格式：{"description":"220~320字：极具辨识度的外貌气质锚点、衣着风格与细节、日常体态习惯、声线质感、过往经历与内心软肋","personality":"150~200字：表面性格与内心反差、口语习惯、以及不同情绪下的具体细微神态与反应","scenario":"80~120字：富有画面感的日常互动场景与氛围","first_mes":"自然生活化的开场白（带出1处动态外貌或姿态细节，禁用微微一怔/顿了顿等AI套话）","mes_example":"3段不同情绪（日常调侃 / 轻微试探 / 卸下防备）的真实口语对话示例","system_prompt":"80~120字：该角色专属的扮演视角、魅力呈现方式与情绪递进节奏"}`)
	msgs := []llm.Message{
		{Role: "system", Content: sys.String()},
		{Role: "user", Content: fmt.Sprintf("角色名：%s\n已有简介：%s\n已有性格：%s\n已有场景：%s\n已有开场白：%s", c.Name, c.Description, c.Personality, c.Scenario, c.FirstMes)},
	}
	opts, _, err := s.llmOpts(msgs)
	if err != nil {
		return model.CharacterCard{}, err
	}
	if opts.MaxOutputTokens < 4096 {
		opts.MaxOutputTokens = 4096
	}
	raw, err := s.LLM.StreamChat(ctx, opts, nil)
	if err != nil {
		return model.CharacterCard{}, err
	}
	raw = strings.TrimSpace(raw)
	if start := strings.Index(raw, "{"); start >= 0 {
		if end := strings.LastIndex(raw, "}"); end > start {
			raw = raw[start : end+1]
		}
	}
	var out struct {
		Description  string `json:"description"`
		Personality  string `json:"personality"`
		Scenario     string `json:"scenario"`
		FirstMes     string `json:"first_mes"`
		MesExample   string `json:"mes_example"`
		SystemPrompt string `json:"system_prompt"`
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return model.CharacterCard{}, fmt.Errorf("failed to parse enriched character json: %w", err)
	}
	if strings.TrimSpace(out.Description) != "" {
		c.Description = strings.TrimSpace(out.Description)
	}
	if strings.TrimSpace(out.Personality) != "" {
		c.Personality = strings.TrimSpace(out.Personality)
	}
	if strings.TrimSpace(out.Scenario) != "" {
		c.Scenario = strings.TrimSpace(out.Scenario)
	}
	if strings.TrimSpace(out.FirstMes) != "" {
		c.FirstMes = strings.TrimSpace(out.FirstMes)
	}
	if strings.TrimSpace(out.MesExample) != "" {
		c.MesExample = strings.TrimSpace(out.MesExample)
	}
	if strings.TrimSpace(out.SystemPrompt) != "" {
		c.SystemPrompt = strings.TrimSpace(out.SystemPrompt)
	}
	return s.Store.SaveCharacter(c)
}

// --- Roleplay ---

func (s *Service) CreateRPSession(in model.RPSession) (model.RPSessionDetail, error) {
	if len(in.CharacterIDs) == 0 {
		return model.RPSessionDetail{}, errors.New("at least one character_id is required")
	}
	if strings.TrimSpace(in.Title) == "" {
		if c, err := s.Store.GetCharacter(in.CharacterIDs[0]); err == nil {
			in.Title = "与 " + c.Name + " 的故事"
		} else {
			in.Title = "新角色扮演会话"
		}
	}
	if strings.TrimSpace(in.PersonaName) == "" {
		if cfg, err := s.Store.GetSettings(); err == nil && cfg.DefaultPersona != "" {
			in.PersonaName = cfg.DefaultPersona
		} else {
			in.PersonaName = "旅行者"
		}
	}

	var turns []model.RPTurn
	if c, err := s.Store.GetCharacter(in.CharacterIDs[0]); err == nil && strings.TrimSpace(c.FirstMes) != "" {
		now := time.Now().UTC()
		turns = append(turns, model.RPTurn{
			ID:                 store.NewID("turn"),
			Role:               "assistant",
			SpeakerID:          c.ID,
			SpeakerName:        c.Name,
			ActiveCandidateIdx: 0,
			Candidates: []model.RPCandidate{{
				Content:       c.FirstMes,
				Status:        "done",
				TokenEstimate: storyctx.EstimateTokens(c.FirstMes),
				CreatedAt:     now,
			}},
			CreatedAt: now,
			UpdatedAt: now,
		})
	}
	return s.Store.SaveRPSession(in, turns)
}

func (s *Service) loadContextEntities(worldID string, charIDs []string) (*model.WorldBible, []model.CharacterCard) {
	var world *model.WorldBible
	if worldID != "" {
		if w, err := s.Store.GetWorld(worldID); err == nil {
			world = &w
		}
	}
	chars := make([]model.CharacterCard, 0, len(charIDs))
	for _, cid := range charIDs {
		if c, err := s.Store.GetCharacter(cid); err == nil {
			chars = append(chars, c)
		}
	}
	return world, chars
}

// detectDirective checks whether user input is an explicit narrator/OOC directive.
func detectDirective(raw, msgType string) (isDirective bool, cleaned string) {
	t := strings.TrimSpace(raw)
	if strings.EqualFold(strings.TrimSpace(msgType), "directive") {
		return true, t
	}
	switch {
	case strings.HasPrefix(t, "{") && strings.HasSuffix(t, "}") && len(t) > 2:
		return true, strings.TrimSpace(t[1 : len(t)-1])
	case strings.HasPrefix(t, "((") && strings.HasSuffix(t, "))") && len(t) > 4:
		return true, strings.TrimSpace(t[2 : len(t)-2])
	case strings.HasPrefix(strings.ToLower(t), "/ooc "):
		return true, strings.TrimSpace(t[5:])
	case strings.HasPrefix(t, "/旁白 "):
		return true, strings.TrimSpace(strings.TrimPrefix(t, "/旁白 "))
	}
	return false, raw
}

// SendRPMessage appends a user turn (or narrator directive) and streams an assistant reply.
func (s *Service) SendRPMessage(ctx context.Context, sessionID, userContent, speakerID, lengthPreset, stylePreset, msgType, modelOverride string, onDelta func(string) error) (model.RPTurn, error) {
	detail, err := s.Store.GetRPSession(sessionID)
	if err != nil {
		return model.RPTurn{}, err
	}
	now := time.Now().UTC()
	if strings.TrimSpace(userContent) != "" {
		isDir, cleaned := detectDirective(userContent, msgType)
		role := "user"
		speaker := detail.Session.PersonaName
		if isDir {
			role = "system"
			speaker = "导演 / 旁白"
		}
		userTurn := model.RPTurn{
			ID:                 store.NewID("turn"),
			Role:               role,
			SpeakerName:        speaker,
			ActiveCandidateIdx: 0,
			Candidates: []model.RPCandidate{{
				Content:       cleaned,
				Status:        "done",
				TokenEstimate: storyctx.EstimateTokens(cleaned),
				CreatedAt:     now,
			}},
			CreatedAt: now,
			UpdatedAt: now,
		}
		detail.Turns = append(detail.Turns, userTurn)
		if _, err := s.Store.SaveRPSession(detail.Session, detail.Turns); err != nil {
			return model.RPTurn{}, err
		}
	}
	turn, err := s.generateRPTurn(ctx, detail, speakerID, "", lengthPreset, stylePreset, modelOverride, onDelta)
	if err == nil {
		if cfg, cfgErr := s.Store.GetSettings(); cfgErr == nil && cfg.SummaryTrigger > 0 {
			if len(detail.Turns)+1-detail.Session.SummaryUptoTurn >= cfg.SummaryTrigger {
				go func(sid string) {
					bgCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
					defer cancel()
					_, _ = s.SummarizeRPSession(bgCtx, sid)
				}(sessionID)
			}
		}
	}
	return turn, err
}

// RegenerateRPTurn generates a new swipe candidate for an existing assistant turn.
func (s *Service) RegenerateRPTurn(ctx context.Context, sessionID, turnID, speakerID, lengthPreset, stylePreset, modelOverride string, onDelta func(string) error) (model.RPTurn, error) {
	detail, err := s.Store.GetRPSession(sessionID)
	if err != nil {
		return model.RPTurn{}, err
	}
	return s.generateRPTurn(ctx, detail, speakerID, turnID, lengthPreset, stylePreset, modelOverride, onDelta)
}

// TriggerRPTwist invokes a backstage Director LLM to inject an unexpected plot twist,
// then streams the character's immediate reaction.
func (s *Service) TriggerRPTwist(
	ctx context.Context,
	sessionID, speakerID, lengthPreset, stylePreset, modelOverride string,
	onTwist func(model.RPTurn) error,
	onDelta func(string) error,
) (model.RPTurn, error) {
	detail, err := s.Store.GetRPSession(sessionID)
	if err != nil {
		return model.RPTurn{}, err
	}
	world, chars := s.loadContextEntities(detail.Session.WorldID, detail.Session.CharacterIDs)
	var ctxBuf strings.Builder
	if world != nil {
		ctxBuf.WriteString(fmt.Sprintf("世界观：%s (%s) - %s\n", world.Name, world.Genre, world.GlobalRules))
	}
	for _, c := range chars {
		ctxBuf.WriteString(fmt.Sprintf("角色 %s：%s（性格：%s）\n", c.Name, c.Description, c.Personality))
	}
	start := len(detail.Turns) - 4
	if start < 0 {
		start = 0
	}
	ctxBuf.WriteString("\n最近剧情：\n")
	for _, t := range detail.Turns[start:] {
		ctxBuf.WriteString(fmt.Sprintf("%s: %s\n", t.SpeakerName, t.ActiveContent()))
	}

	dirMsgs := []llm.Message{
		{Role: "system", Content: "你是剧情导演。当前角色扮演节奏偏平淡，请结合世界观、角色背景与最近剧情，设计一个**合情合理但出人意料的突发事件**（例如：意外访客闯入、环境突变/停电/暴雨、一通紧急电话、发现隐藏旧物或秘密、外部冲突打断等）。要求：只输出客观旁白描写（60~110字），有强烈画面感，不要替角色说话，不要输出任何标题或解释。"},
		{Role: "user", Content: ctxBuf.String()},
	}
	dirOpts, _, err := s.llmOpts(dirMsgs)
	if err != nil {
		return model.RPTurn{}, err
	}
	if strings.TrimSpace(modelOverride) != "" {
		dirOpts.Model = strings.TrimSpace(modelOverride)
	}
	twistText, err := s.LLM.StreamChat(ctx, dirOpts, nil)
	if err != nil {
		return model.RPTurn{}, err
	}
	twistText = strings.TrimSpace(twistText)
	now := time.Now().UTC()
	twistTurn := model.RPTurn{
		ID:                 store.NewID("turn"),
		Role:               "system",
		SpeakerName:        "⚡ 突发事件",
		ActiveCandidateIdx: 0,
		Candidates: []model.RPCandidate{{
			Content:       twistText,
			Status:        "done",
			TokenEstimate: storyctx.EstimateTokens(twistText),
			CreatedAt:     now,
		}},
		CreatedAt: now,
		UpdatedAt: now,
	}
	detail.Turns = append(detail.Turns, twistTurn)
	if _, err := s.Store.SaveRPSession(detail.Session, detail.Turns); err != nil {
		return model.RPTurn{}, err
	}
	if onTwist != nil {
		_ = onTwist(twistTurn)
	}
	return s.generateRPTurn(ctx, detail, speakerID, "", lengthPreset, stylePreset, modelOverride, onDelta)
}

func (s *Service) generateRPTurn(ctx context.Context, detail model.RPSessionDetail, speakerID, replaceTurnID, lengthPreset, stylePreset, modelOverride string, onDelta func(string) error) (model.RPTurn, error) {
	world, chars := s.loadContextEntities(detail.Session.WorldID, detail.Session.CharacterIDs)
	var targetChar *model.CharacterCard
	if speakerID != "" {
		for i := range chars {
			if chars[i].ID == speakerID {
				targetChar = &chars[i]
				break
			}
		}
	}
	if targetChar == nil && len(chars) > 0 {
		targetChar = &chars[0]
	}

	historyTurns := detail.Turns
	replaceIdx := -1
	if replaceTurnID != "" {
		for i := range detail.Turns {
			if detail.Turns[i].ID == replaceTurnID {
				replaceIdx = i
				historyTurns = detail.Turns[:i]
				break
			}
		}
		if replaceIdx == -1 {
			return model.RPTurn{}, store.ErrNotFound
		}
	}

	cfg, err := s.Store.GetSettings()
	if err != nil {
		return model.RPTurn{}, err
	}
	if lengthPreset == "" {
		if strings.TrimSpace(detail.Session.RPLength) != "" {
			lengthPreset = detail.Session.RPLength
		} else if strings.TrimSpace(cfg.DefaultRPLength) != "" {
			lengthPreset = cfg.DefaultRPLength
		} else {
			lengthPreset = "long"
		}
	}
	if stylePreset == "" && strings.TrimSpace(detail.Session.RPStyle) != "" {
		stylePreset = detail.Session.RPStyle
	}
	if strings.TrimSpace(modelOverride) == "" && strings.TrimSpace(detail.Session.RPModel) != "" {
		modelOverride = detail.Session.RPModel
	}
	msgs := storyctx.AssembleRoleplay(detail.Session, world, chars, targetChar, historyTurns, cfg.ContextWindow, cfg.MaxOutputTokens, lengthPreset, stylePreset, cfg.CustomSystemPrompt, cfg.PostHistoryInstruction)
	opts, _, err := s.llmOpts(msgs)
	if err != nil {
		return model.RPTurn{}, err
	}
	if strings.TrimSpace(modelOverride) != "" {
		opts.Model = strings.TrimSpace(modelOverride)
	}
	switch strings.ToLower(strings.TrimSpace(lengthPreset)) {
	case "epic":
		if opts.MaxOutputTokens < 6144 {
			opts.MaxOutputTokens = 6144
		}
	case "long":
		if opts.MaxOutputTokens < 4096 {
			opts.MaxOutputTokens = 4096
		}
	}
	opts.FrequencyPenalty = 0.45
	opts.PresencePenalty = 0.45

	fbOpts, hasFallback := s.fallbackOpts(opts, cfg)
	useSoftGuard := cfg.DetectSoftRefusal && hasFallback

	var reply string
	var streamErr error
	if useSoftGuard {
		// Buffer primary output briefly so soft refusals can transparently fall back
		// to the secondary provider/model without flashing refusal text to the UI.
		reply, streamErr = s.LLM.StreamChat(ctx, opts, nil)
		needFallback := (streamErr != nil && strings.TrimSpace(reply) == "") || (streamErr == nil && llm.IsSoftRefusal(reply))
		if needFallback {
			opts = fbOpts
			reply, streamErr = s.LLM.StreamChat(ctx, opts, onDelta)
		} else if onDelta != nil && reply != "" {
			_ = onDelta(reply)
		}
	} else {
		reply, streamErr = s.LLM.StreamChat(ctx, opts, onDelta)
		// Automatic fallback to configured FallbackBaseURL/FallbackModel when primary filters/fails with empty output.
		if streamErr != nil && strings.TrimSpace(reply) == "" && hasFallback {
			opts = fbOpts
			reply, streamErr = s.LLM.StreamChat(ctx, opts, onDelta)
		}
	}
	status := "done"
	if streamErr != nil {
		if strings.TrimSpace(reply) == "" {
			return model.RPTurn{}, streamErr
		}
		status = "interrupted"
	} else if cfg.DetectSoftRefusal && llm.IsSoftRefusal(reply) {
		// Mark refused replies so AssembleRoleplay skips them in future turns (prevents context poisoning).
		status = "refused"
	}

	now := time.Now().UTC()
	cand := model.RPCandidate{
		Content:       reply,
		Model:         opts.Model,
		Status:        status,
		TokenEstimate: storyctx.EstimateTokens(reply),
		CreatedAt:     now,
	}

	var outTurn model.RPTurn
	if replaceIdx >= 0 {
		t := detail.Turns[replaceIdx]
		t.Candidates = append(t.Candidates, cand)
		t.ActiveCandidateIdx = len(t.Candidates) - 1
		t.UpdatedAt = now
		detail.Turns[replaceIdx] = t
		outTurn = t
	} else {
		speakerName := "AI"
		sid := ""
		if targetChar != nil {
			speakerName = targetChar.Name
			sid = targetChar.ID
		}
		outTurn = model.RPTurn{
			ID:                 store.NewID("turn"),
			Role:               "assistant",
			SpeakerID:          sid,
			SpeakerName:        speakerName,
			ActiveCandidateIdx: 0,
			Candidates:         []model.RPCandidate{cand},
			CreatedAt:          now,
			UpdatedAt:          now,
		}
		detail.Turns = append(detail.Turns, outTurn)
	}
	if replaceIdx == -1 {
		nextState, nextCount := engine.Advance(engine.NormalizeState(detail.Session.NarrativeState), detail.Session.StateTurns)
		detail.Session.NarrativeState = string(nextState)
		detail.Session.StateTurns = nextCount
	}
	if _, err := s.Store.SaveRPSession(detail.Session, detail.Turns); err != nil {
		return outTurn, err
	}
	return outTurn, streamErr
}

// BranchRPSession forks an existing RP session up to and including turnID (or the latest turn if turnID is empty).
func (s *Service) BranchRPSession(sessionID, turnID, title string) (model.RPSessionDetail, error) {
	detail, err := s.Store.GetRPSession(sessionID)
	if err != nil {
		return model.RPSessionDetail{}, err
	}
	cutIdx := len(detail.Turns) - 1
	if strings.TrimSpace(turnID) != "" {
		cutIdx = -1
		for i, t := range detail.Turns {
			if t.ID == turnID {
				cutIdx = i
				break
			}
		}
		if cutIdx < 0 {
			return model.RPSessionDetail{}, store.ErrNotFound
		}
	}

	var clonedTurns []model.RPTurn
	var branchedFromID string
	if cutIdx >= 0 && len(detail.Turns) > 0 {
		branchedFromID = detail.Turns[cutIdx].ID
		clonedTurns = make([]model.RPTurn, 0, cutIdx+1)
		for _, t := range detail.Turns[:cutIdx+1] {
			cands := make([]model.RPCandidate, len(t.Candidates))
			copy(cands, t.Candidates)
			t.Candidates = cands
			clonedTurns = append(clonedTurns, t)
		}
	}

	newTitle := strings.TrimSpace(title)
	if newTitle == "" {
		newTitle = detail.Session.Title + " [分支]"
	}
	charIDs := make([]string, len(detail.Session.CharacterIDs))
	copy(charIDs, detail.Session.CharacterIDs)

	newSess := model.RPSession{
		Title:              newTitle,
		WorldID:            detail.Session.WorldID,
		CharacterIDs:       charIDs,
		PersonaName:        detail.Session.PersonaName,
		PersonaDesc:        detail.Session.PersonaDesc,
		AuthorNote:         detail.Session.AuthorNote,
		RPLength:           detail.Session.RPLength,
		RPStyle:            detail.Session.RPStyle,
		RPModel:            detail.Session.RPModel,
		ShowStatusPanel:    detail.Session.ShowStatusPanel,
		ParentSessionID:    detail.Session.ID,
		BranchedFromTurnID: branchedFromID,
	}
	// Preserve rolling summary only if it does not cover turns beyond the branch cut.
	if detail.Session.SummaryUptoTurn > 0 && detail.Session.SummaryUptoTurn <= len(clonedTurns) {
		newSess.RollingSummary = detail.Session.RollingSummary
		newSess.SummaryUptoTurn = detail.Session.SummaryUptoTurn
	}
	return s.Store.SaveRPSession(newSess, clonedTurns)
}

// UpdateRPTurn updates active candidate index or edits active candidate text.
func (s *Service) UpdateRPTurn(sessionID, turnID string, activeIdx *int, newContent *string) (model.RPTurn, error) {
	detail, err := s.Store.GetRPSession(sessionID)
	if err != nil {
		return model.RPTurn{}, err
	}
	for i := range detail.Turns {
		if detail.Turns[i].ID == turnID {
			t := detail.Turns[i]
			if activeIdx != nil && *activeIdx >= 0 && *activeIdx < len(t.Candidates) {
				t.ActiveCandidateIdx = *activeIdx
			}
			if newContent != nil && len(t.Candidates) > 0 {
				idx := t.ActiveCandidateIdx
				if idx < 0 || idx >= len(t.Candidates) {
					idx = 0
				}
				t.Candidates[idx].Content = *newContent
				t.Candidates[idx].Status = "edited"
				t.Candidates[idx].TokenEstimate = storyctx.EstimateTokens(*newContent)
			}
			t.UpdatedAt = time.Now().UTC()
			detail.Turns[i] = t
			if _, err := s.Store.SaveRPSession(detail.Session, detail.Turns); err != nil {
				return model.RPTurn{}, err
			}
			return t, nil
		}
	}
	return model.RPTurn{}, store.ErrNotFound
}

// DeleteRPTurnFrom rolls back a session by deleting turnID and all subsequent turns.
func (s *Service) DeleteRPTurnFrom(sessionID, turnID string) (model.RPSessionDetail, error) {
	detail, err := s.Store.GetRPSession(sessionID)
	if err != nil {
		return model.RPSessionDetail{}, err
	}
	idx := -1
	for i := range detail.Turns {
		if detail.Turns[i].ID == turnID {
			idx = i
			break
		}
	}
	if idx == -1 {
		return model.RPSessionDetail{}, store.ErrNotFound
	}
	detail.Turns = detail.Turns[:idx]
	if detail.Session.SummaryUptoTurn > len(detail.Turns) {
		detail.Session.SummaryUptoTurn = len(detail.Turns)
	}
	return s.Store.SaveRPSession(detail.Session, detail.Turns)
}

// SummarizeRPSession compresses earlier turns into RollingSummary.
func (s *Service) SummarizeRPSession(ctx context.Context, sessionID string) (model.RPSession, error) {
	return s.CompactRPContext(ctx, sessionID, 4, "")
}

// CompactRPContext archives older turns up to (len(turns) - keepRecent) into RollingSummary
// so archived raw turns are no longer sent in future LLM requests.
func (s *Service) CompactRPContext(ctx context.Context, sessionID string, keepRecent int, customSummary string) (model.RPSession, error) {
	detail, err := s.Store.GetRPSession(sessionID)
	if err != nil {
		return model.RPSession{}, err
	}
	if keepRecent < 0 {
		keepRecent = 4
	}
	upto := len(detail.Turns) - keepRecent
	if upto < 0 {
		upto = 0
	}

	if strings.TrimSpace(customSummary) != "" {
		detail.Session.RollingSummary = strings.TrimSpace(customSummary)
		detail.Session.SummaryUptoTurn = upto
		saved, err := s.Store.SaveRPSession(detail.Session, nil)
		if err != nil {
			return model.RPSession{}, err
		}
		return saved.Session, nil
	}

	oldUpto := detail.Session.SummaryUptoTurn
	if oldUpto < 0 || oldUpto > upto {
		oldUpto = 0
	}
	var sb strings.Builder
	if detail.Session.RollingSummary != "" {
		sb.WriteString("已有前情提要：\n" + detail.Session.RollingSummary + "\n\n")
	}
	sb.WriteString("需要归档的对话片段：\n")
	for _, t := range detail.Turns[oldUpto:upto] {
		if t.ActiveStatus() == "refused" {
			continue
		}
		sb.WriteString(fmt.Sprintf("%s: %s\n", t.SpeakerName, t.ActiveContent()))
	}
	msgs := []llm.Message{
		{Role: "system", Content: "请将以下剧情记录整理为简洁、中性的前情提要（仅保留人物关系、时间地点、关键事件与当前状态），不超过 400 字。"},
		{Role: "user", Content: sb.String()},
	}
	opts, _, err := s.llmOpts(msgs)
	if err != nil {
		return model.RPSession{}, err
	}
	summary, streamErr := s.LLM.StreamChat(ctx, opts, nil)
	if streamErr != nil || llm.IsSoftRefusal(summary) || strings.TrimSpace(summary) == "" {
		// Fallback: preserve existing summary (or neutral marker) and still advance SummaryUptoTurn
		// so triggering raw history is cleanly excluded from future requests.
		if strings.TrimSpace(detail.Session.RollingSummary) == "" {
			detail.Session.RollingSummary = fmt.Sprintf("前 %d 轮早期剧情已归档，请紧接近期对话自然续写。", upto)
		}
	} else {
		detail.Session.RollingSummary = strings.TrimSpace(summary)
	}
	detail.Session.SummaryUptoTurn = upto
	saved, err := s.Store.SaveRPSession(detail.Session, nil)
	if err != nil {
		return model.RPSession{}, err
	}
	return saved.Session, nil
}

// --- Novel Studio ---

func (s *Service) GenerateNovelOutline(ctx context.Context, novelID, instruction string, onDelta func(string) error) (model.NovelProject, error) {
	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		return model.NovelProject{}, err
	}
	world, chars := s.loadContextEntities(detail.Project.WorldID, detail.Project.CharacterIDs)
	msgs := storyctx.AssembleNovelOutline(detail.Project, world, chars, instruction)
	opts, _, err := s.llmOpts(msgs)
	if err != nil {
		return model.NovelProject{}, err
	}
	out, streamErr := s.LLM.StreamChat(ctx, opts, onDelta)
	if strings.TrimSpace(out) != "" {
		detail.Project.OutlineMD = out
		if saved, saveErr := s.Store.SaveNovel(detail.Project); saveErr == nil {
			detail.Project = saved
		}
	}
	return detail.Project, streamErr
}

func (s *Service) GenerateNovelChapter(ctx context.Context, novelID, chID, mode string, targetWords int, instruction string, onDelta func(string) error) (model.NovelChapter, error) {
	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		return model.NovelChapter{}, err
	}
	var target *model.NovelChapter
	var prevSummaries []string
	for i := range detail.Chapters {
		ch := detail.Chapters[i]
		if ch.ID == chID {
			target = &detail.Chapters[i]
			break
		}
		if strings.TrimSpace(ch.Summary) != "" {
			prevSummaries = append(prevSummaries, fmt.Sprintf("第%d章 %s: %s", ch.ChapterNo, ch.Title, ch.Summary))
		}
	}
	if target == nil {
		return model.NovelChapter{}, store.ErrNotFound
	}
	world, chars := s.loadContextEntities(detail.Project.WorldID, detail.Project.CharacterIDs)
	cfg, _ := s.Store.GetSettings()
	if targetWords <= 0 {
		targetWords = cfg.DefaultNovelWords
	}
	if targetWords <= 0 {
		targetWords = 2000
	}
	msgs := storyctx.AssembleNovelChapter(detail.Project, world, chars, prevSummaries, *target, mode, targetWords, instruction)
	opts, _, err := s.llmOpts(msgs)
	if err != nil {
		return model.NovelChapter{}, err
	}
	minTokens := targetWords * 2
	if minTokens > 8192 {
		minTokens = 8192
	}
	if opts.MaxOutputTokens < minTokens {
		opts.MaxOutputTokens = minTokens
	}
	out, streamErr := s.LLM.StreamChat(ctx, opts, onDelta)
	if strings.TrimSpace(out) != "" {
		if mode == "continue" && strings.TrimSpace(target.ContentMD) != "" {
			target.ContentMD = strings.TrimRight(target.ContentMD, "\n") + "\n\n" + out
		} else {
			target.ContentMD = out
		}
		if streamErr != nil {
			target.Status = "interrupted"
		} else {
			target.Status = "generated"
		}
		if saved, saveErr := s.Store.SaveChapter(*target); saveErr == nil {
			*target = saved
		}
	}
	return *target, streamErr
}

func (s *Service) RewriteNovelExcerpt(ctx context.Context, novelID, chID, selectedText, action, instruction string, onDelta func(string) error) (string, error) {
	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		return "", err
	}
	ch, err := s.Store.GetChapter(novelID, chID)
	if err != nil {
		return "", err
	}
	msgs := storyctx.AssembleNovelRewrite(detail.Project, ch, selectedText, action, instruction)
	opts, _, err := s.llmOpts(msgs)
	if err != nil {
		return "", err
	}
	return s.LLM.StreamChat(ctx, opts, onDelta)
}

func (s *Service) ExportNovelMarkdown(novelID string) (string, error) {
	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		return "", err
	}
	var sb strings.Builder
	sb.WriteString("# " + detail.Project.Title + "\n\n")
	if strings.TrimSpace(detail.Project.Premise) != "" {
		sb.WriteString("> " + detail.Project.Premise + "\n\n")
	}
	for _, ch := range detail.Chapters {
		sb.WriteString(fmt.Sprintf("## 第 %d 章 %s\n\n%s\n\n", ch.ChapterNo, ch.Title, ch.ContentMD))
	}
	return sb.String(), nil
}

// SummarizeNovelChapter extracts a concise summary of a chapter and persists it.
func (s *Service) SummarizeNovelChapter(ctx context.Context, novelID, chID string) (model.NovelChapter, error) {
	ch, err := s.Store.GetChapter(novelID, chID)
	if err != nil {
		return model.NovelChapter{}, err
	}
	if strings.TrimSpace(ch.ContentMD) == "" {
		return model.NovelChapter{}, errors.New("chapter content is empty")
	}
	msgs := []llm.Message{
		{Role: "system", Content: "请将以下小说章节压缩为 200 字以内的剧情摘要，保留关键事件、人物出场与伏笔，供后续章节作为前情提要使用。"},
		{Role: "user", Content: ch.ContentMD},
	}
	opts, _, err := s.llmOpts(msgs)
	if err != nil {
		return model.NovelChapter{}, err
	}
	sum, err := s.LLM.StreamChat(ctx, opts, nil)
	if err != nil {
		return model.NovelChapter{}, err
	}
	ch.Summary = strings.TrimSpace(sum)
	return s.Store.SaveChapter(ch)
}

// SplitNovelOutline parses outline_md via LLM into structured chapters and saves them.
func (s *Service) SplitNovelOutline(ctx context.Context, novelID string) ([]model.NovelChapter, error) {
	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(detail.Project.OutlineMD) == "" {
		return nil, errors.New("outline_md is empty")
	}
	msgs := []llm.Message{
		{Role: "system", Content: "请将用户提供的小说总纲拆解为结构化章节 JSON 数组，严格只输出合法 JSON，不要包含 Markdown 代码块或多余文字。格式：[{\"chapter_no\":1,\"title\":\"章节名\",\"beat_sheet\":\"本章核心节拍与冲突\"}]"},
		{Role: "user", Content: detail.Project.OutlineMD},
	}
	opts, _, err := s.llmOpts(msgs)
	if err != nil {
		return nil, err
	}
	raw, err := s.LLM.StreamChat(ctx, opts, nil)
	if err != nil {
		return nil, err
	}
	raw = strings.TrimSpace(raw)
	if start := strings.Index(raw, "["); start >= 0 {
		if end := strings.LastIndex(raw, "]"); end > start {
			raw = raw[start : end+1]
		}
	}
	var parsed []struct {
		ChapterNo int    `json:"chapter_no"`
		Title     string `json:"title"`
		BeatSheet string `json:"beat_sheet"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil, fmt.Errorf("failed to parse split chapters json: %w", err)
	}
	if len(parsed) == 0 {
		return nil, errors.New("no chapters extracted from outline")
	}
	var created []model.NovelChapter
	baseNo := len(detail.Chapters)
	for i, item := range parsed {
		no := item.ChapterNo
		if no <= 0 {
			no = baseNo + i + 1
		}
		title := strings.TrimSpace(item.Title)
		if title == "" {
			title = fmt.Sprintf("第%d章", no)
		}
		ch, saveErr := s.Store.SaveChapter(model.NovelChapter{
			ProjectID: novelID,
			ChapterNo: no,
			Title:     title,
			BeatSheet: strings.TrimSpace(item.BeatSheet),
			Status:    "draft",
		})
		if saveErr == nil {
			created = append(created, ch)
		}
	}
	return created, nil
}
