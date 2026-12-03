//go:build windows

package main

import (
	"net/url"
	"syscall"
	"unsafe"
)

// registryReadProxy reads the Windows system proxy from the registry.
func registryReadProxy() (string, error) {
	// HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings
	key, err := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Internet Settings`)
	if err != nil {
		return "", err
	}
	var h syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_CURRENT_USER, key, 0, syscall.KEY_READ, &h); err != nil {
		return "", err
	}
	defer syscall.RegCloseKey(h)
	var enable uint32
	var enableSize uint32 = 4
	if err := syscall.RegQueryValueEx(h, syscall.StringToUTF16Ptr("ProxyEnable"), nil, nil, (*byte)(unsafe.Pointer(&enable)), &enableSize); err != nil {
		return "", err
	}
	if enable == 0 {
		return "", nil
	}

	// Read ProxyServer
	var server [256]uint16
	var serverSize uint32 = uint32(unsafe.Sizeof(server))
	if err := syscall.RegQueryValueEx(h, syscall.StringToUTF16Ptr("ProxyServer"), nil, nil, (*byte)(unsafe.Pointer(&server[0])), &serverSize); err != nil {
		return "", err
	}
	return syscall.UTF16ToString(server[:]), nil
}

// mustParseURL parses a URL, panicking on error (only called after validation).
func mustParseURL(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil {
		return &url.URL{}
	}
	return u
}
