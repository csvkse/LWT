module linuxwebtool.local/story-studio

go 1.24

require (
	golang.org/x/text v0.24.0
	lwt/shared/lwtkit v0.0.0
)

replace lwt/shared/lwtkit => ../_shared/lwtkit
