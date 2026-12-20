//go:build !unix

package main

type childExit struct {
	code int
	err  error
}

type childReaper struct{}

func newChildReaper() *childReaper                  { return nil }
func (r *childReaper) start()                       {}
func (r *childReaper) stop()                        {}
func (r *childReaper) reapOnce() int                { return 0 }
func (r *childReaper) lockStart()                   {}
func (r *childReaper) unlockStart()                 {}
func (r *childReaper) registerLocked(int) <-chan childExit {
	return nil
}
