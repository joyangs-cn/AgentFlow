package updater

import (
	"errors"

	"modelreporter/agent-flow/internal/delta"
)

// ErrDeltaEngineUnavailable indicates that no binary delta patch applier is wired.
var ErrDeltaEngineUnavailable = errors.New("delta patch engine unavailable")

var applyDeltaPatch = delta.Apply

// SetDeltaApplier replaces the binary delta applier function (primarily for tests)
// and returns a restore closure that reinstates the previous applier.
func SetDeltaApplier(fn func(oldData, patchData []byte) ([]byte, error)) (restore func()) {
	prev := applyDeltaPatch
	if fn == nil {
		applyDeltaPatch = func(oldData, patchData []byte) ([]byte, error) {
			return nil, ErrDeltaEngineUnavailable
		}
	} else {
		applyDeltaPatch = fn
	}
	return func() {
		applyDeltaPatch = prev
	}
}
