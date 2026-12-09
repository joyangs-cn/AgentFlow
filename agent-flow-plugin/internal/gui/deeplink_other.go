//go:build !windows

package gui

func registerDeepLinkProtocol(_ string) error {
	return nil
}
