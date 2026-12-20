//go:build !linux

package rawsock

import (
	"context"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

func SampleStorm(_ context.Context, ifaceName string, _ time.Duration) model.StormReport {
	return model.StormReport{Interface: ifaceName, Error: "passive storm sampling requires Linux"}
}

func ClassifyStorm(_ model.StormReport) []model.LanFinding { return nil }
