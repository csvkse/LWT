package domain

import (
	"errors"
	"fmt"
)

// AppError provides a stable error code, human-readable message, HTTP status,
// and retryability flag across all API and service layers.
type AppError struct {
	Code       string `json:"code"`
	Message    string `json:"message"`
	Retryable  bool   `json:"retryable"`
	HTTPStatus int    `json:"-"`
	Cause      error  `json:"-"`
}

func (e *AppError) Error() string {
	if e.Cause != nil {
		return fmt.Sprintf("%s: %s (%v)", e.Code, e.Message, e.Cause)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func (e *AppError) Unwrap() error {
	return e.Cause
}

func NewError(code string, status int, retryable bool, msg string, cause error) *AppError {
	return &AppError{
		Code:       code,
		Message:    msg,
		Retryable:  retryable,
		HTTPStatus: status,
		Cause:      cause,
	}
}

func AsAppError(err error) *AppError {
	if err == nil {
		return nil
	}
	var ae *AppError
	if errors.As(err, &ae) {
		return ae
	}
	return &AppError{
		Code:       "INTERNAL_ERROR",
		Message:    err.Error(),
		Retryable:  false,
		HTTPStatus: 500,
		Cause:      err,
	}
}

// Common error constructors.
func ErrBadRequest(code, msg string) *AppError {
	return NewError(code, 400, false, msg, nil)
}

func ErrForbidden(code, msg string) *AppError {
	return NewError(code, 403, false, msg, nil)
}

func ErrNotFound(code, msg string) *AppError {
	return NewError(code, 404, false, msg, nil)
}

func ErrConflict(code, msg string) *AppError {
	return NewError(code, 409, false, msg, nil)
}

func ErrUpstream(code, msg string, retryable bool, cause error) *AppError {
	return NewError(code, 502, retryable, msg, cause)
}

func ErrTimeout(msg string, cause error) *AppError {
	return NewError("UPSTREAM_TIMEOUT", 504, true, msg, cause)
}
