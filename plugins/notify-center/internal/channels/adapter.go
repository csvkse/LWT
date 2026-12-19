package channels

import (
	"context"
	"os"
	"strings"

	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/security"
)

// DeliveryError 描述一次投递失败及其是否允许重试。
type DeliveryError struct {
	HTTPStatus int
	Retryable  bool
	Message    string
}

func (e *DeliveryError) Error() string { return e.Message }

// ChannelAdapter 统一抽象各通知渠道发送策略（Strategy / Adapter 模式）。
type ChannelAdapter interface {
	Send(ctx context.Context, ch model.ChannelConfig, n model.Notification) (httpStatus int, err error)
}

// ResolveSecret 按「环境变量引用 -> 内联密钥」顺序解析凭据，并立即登记到脱敏器。
func ResolveSecret(ch model.ChannelConfig, logicalKey string, masker *security.Masker) string {
	val := ""
	if envName := strings.TrimSpace(ch.EnvSecretKeys[logicalKey]); envName != "" {
		val = os.Getenv(envName)
	}
	if val == "" && ch.InlineSecrets != nil {
		val = ch.InlineSecrets[logicalKey]
	}
	if val != "" && masker != nil {
		masker.Register(val)
	}
	return val
}
