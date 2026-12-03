//go:build !windows

package main

// setSystemProxy is a no-op on non-Windows platforms.
func setSystemProxy() {}
