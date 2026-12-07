package model

import (
	"errors"
	"time"
)

var (
	ErrNotFound     = errors.New("panorama item not found")
	ErrInvalidMedia = errors.New("invalid or unsupported image format")
	ErrInvalidInput = errors.New("invalid input")
	ErrTooLarge     = errors.New("uploaded file exceeds size limit")
)

const (
	ProjectionEquirectangular = "equirectangular"
	ProjectionCylindrical     = "cylindrical"
	ProjectionAuto            = "auto"
)

// InitialView defines the default camera orientation in degrees.
type InitialView struct {
	Yaw   float64 `json:"yaw"`
	Pitch float64 `json:"pitch"`
	Fov   float64 `json:"fov"`
}

// PanoramaItem represents a stored 360 panoramic image and its metadata.
type PanoramaItem struct {
	ID           string      `json:"id"`
	Title        string      `json:"title"`
	Description  string      `json:"description"`
	FileName     string      `json:"fileName"`
	MimeType     string      `json:"mimeType"`
	SizeBytes    int64       `json:"sizeBytes"`
	Width        int         `json:"width"`
	Height       int         `json:"height"`
	Projection   string      `json:"projection"`
	HasThumbnail bool        `json:"hasThumbnail"`
	InitialView  InitialView `json:"initialView"`
	Tags         []string    `json:"tags"`
	CreatedAt    time.Time   `json:"createdAt"`
	UpdatedAt    time.Time   `json:"updatedAt"`
}

// PatchRequest defines mutable fields on an existing PanoramaItem.
type PatchRequest struct {
	Title       *string      `json:"title,omitempty"`
	Description *string      `json:"description,omitempty"`
	Projection  *string      `json:"projection,omitempty"`
	Tags        *[]string    `json:"tags,omitempty"`
	InitialView *InitialView `json:"initialView,omitempty"`
}

// ListResponse is the paginated query envelope for GET /api/items.
type ListResponse struct {
	Items    []PanoramaItem `json:"items"`
	Total    int            `json:"total"`
	Page     int            `json:"page"`
	PageSize int            `json:"pageSize"`
}

// DefaultInitialView returns centered eye-level framing with 75-degree vertical FOV.
func DefaultInitialView() InitialView {
	return InitialView{Yaw: 0, Pitch: 0, Fov: 75}
}

// IsValidProjection validates supported projection identifiers.
func IsValidProjection(p string) bool {
	return p == ProjectionEquirectangular || p == ProjectionCylindrical
}
