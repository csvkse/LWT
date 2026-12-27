// Package engine implements the Narrative FSM, Composable Prompt Strategies,
// and FallbackAdapter decorator for story-studio.
package engine

import (
	"context"
	"strings"

	"linuxwebtool.local/story-studio/internal/llm"
)

// --- 1. Narrative FSM ---

type NarrativeState string

const (
	StateOpening   NarrativeState = "opening"
	StateDaily     NarrativeState = "daily"
	StateTension   NarrativeState = "tension"
	StateClimax    NarrativeState = "climax"
	StateAftermath NarrativeState = "aftermath"
)

// NormalizeState ensures a valid state, defaulting to opening.
func NormalizeState(s string) NarrativeState {
	switch NarrativeState(strings.ToLower(strings.TrimSpace(s))) {
	case StateOpening:
		return StateOpening
	case StateDaily:
		return StateDaily
	case StateTension:
		return StateTension
	case StateClimax:
		return StateClimax
	case StateAftermath:
		return StateAftermath
	default:
		return StateOpening
	}
}

// Advance transitions the narrative state machine based on turns spent in current state.
func Advance(cur NarrativeState, turnsInState int) (NarrativeState, int) {
	switch cur {
	case StateOpening:
		if turnsInState >= 2 {
			return StateDaily, 0
		}
	case StateDaily:
		if turnsInState >= 3 {
			return StateTension, 0
		}
	case StateTension:
		if turnsInState >= 3 {
			return StateClimax, 0
		}
	case StateClimax:
		if turnsInState >= 2 {
			return StateAftermath, 0
		}
	case StateAftermath:
		if turnsInState >= 2 {
			return StateDaily, 0
		}
	}
	return cur, turnsInState + 1
}

// StatePrompt returns the narrative directive for the current FSM state.
func StatePrompt(st NarrativeState) string {
	switch st {
	case StateOpening:
		return "[当前剧情阶段：开篇铺垫 (Opening)] 建立场景氛围与人物初印象，自然抛出一两个可供后续展开的小钩子。"
	case StateDaily:
		return "[当前剧情阶段：日常升温 (Daily)] 通过生活化细节、微妙试探与性格反差拉近关系，同时埋下暗线或小摩擦。"
	case StateTension:
		return "[当前剧情阶段：张力拉扯 (Tension)] 放慢节奏、放大冲突或暧昧悬念，强化潜台词、微表情与情绪博弈，不可平淡带过。"
	case StateClimax:
		return "[当前剧情阶段：高潮转折 (Climax)] 集中释放积蓄的情绪或外部冲突，给出最具冲击力与记忆点的关键抉择或表白/对峙。"
	case StateAftermath:
		return "[当前剧情阶段：余韵沉淀 (Aftermath)] 描写高潮后的细腻余波、心理变化与关系微妙进阶，为下一轮循环蓄力。"
	default:
		return ""
	}
}

// --- 2. Composable Prompt Strategy ---

// PromptStrategy appends one modular instruction block.
type PromptStrategy interface {
	ID() string
	Instruction() string
}

type staticStrategy struct {
	id   string
	text string
}

func (s staticStrategy) ID() string          { return s.id }
func (s staticStrategy) Instruction() string { return s.text }

// DefaultStrategies returns the default enabled strategy IDs.
func DefaultStrategies() []string {
	return []string{"appearance", "cinematic", "proactive", "anti_cliche"}
}

var registry = map[string]PromptStrategy{
	"appearance": staticStrategy{
		id:   "appearance",
		text: "[策略·动态外貌与姿态特写] 每轮自然穿插 1~2 处与当下动作结合的外貌、发丝、眉眼、手腕、身姿衣料线条与声线气息细节，借姿态凸显角色独特魅力。",
	},
	"cinematic": staticStrategy{
		id:   "cinematic",
		text: "[策略·电影镜头与五感] 运用远景到特写的镜头切换与光影、声响、温度、触感描写，增强沉浸画面感。",
	},
	"proactive": staticStrategy{
		id:   "proactive",
		text: "[策略·强主动推进] 严禁原地踏步与纯口水寒暄，每轮必须至少主动带出一个新话题、新举动、新细节或环境微变化。",
	},
	"anti_cliche": staticStrategy{
		id:   "anti_cliche",
		text: "[策略·去套话自然口语] 禁用「微微一怔」「顿了顿」「唇角勾起一抹弧度」「眼神一暗」等高频 AI 套话，禁止每句前机械加括号动作。",
	},
}

// ComposeStrategies merges selected strategies in deterministic order.
func ComposeStrategies(ids []string) string {
	if len(ids) == 0 {
		ids = DefaultStrategies()
	}
	var sb strings.Builder
	seen := map[string]bool{}
	for _, id := range ids {
		key := strings.ToLower(strings.TrimSpace(id))
		if seen[key] {
			continue
		}
		if strat, ok := registry[key]; ok {
			seen[key] = true
			sb.WriteString(strat.Instruction())
			sb.WriteByte('\n')
		}
	}
	return sb.String()
}

// --- 3. Fallback Adapter Decorator ---

type Streamer interface {
	StreamChat(ctx context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error)
}

// FallbackAdapter wraps a primary Streamer and transparently retries with FallbackModel
// when the primary model fails or returns empty content.
type FallbackAdapter struct {
	Primary       Streamer
	FallbackModel string
}

func (a *FallbackAdapter) StreamChat(ctx context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error) {
	reply, err := a.Primary.StreamChat(ctx, opts, onDelta)
	if err != nil && strings.TrimSpace(reply) == "" {
		fb := strings.TrimSpace(a.FallbackModel)
		if fb != "" && fb != opts.Model {
			opts.Model = fb
			return a.Primary.StreamChat(ctx, opts, onDelta)
		}
	}
	return reply, err
}
