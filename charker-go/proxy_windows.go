//go:build windows

package main

import (
	"os"
	"strings"
	"syscall"
	"unsafe"
)

// setSystemProxy reads the Windows system proxy from the registry and
// sets HTTPS_PROXY / HTTP_PROXY env vars so Go's HTTP client (used by
// the updater) can reach GitHub through the proxy. This only affects
// HTTP requests, not BLE or other connections.
func setSystemProxy() {
	for _, key := range []string{
		`Software\Microsoft\Windows\CurrentVersion\Internet Settings`,
	} {
		k, err := syscall.UTF16PtrFromString(key)
		if err != nil {
			continue
		}
		var h syscall.Handle
		if err := syscall.RegOpenKeyEx(syscall.HKEY_CURRENT_USER, k, 0, syscall.KEY_READ, &h); err != nil {
			continue
		}
		var enable uint32
		var enableSize uint32 = 4
		if err := syscall.RegQueryValueEx(h, syscall.StringToUTF16Ptr("ProxyEnable"), nil, nil, (*byte)(unsafe.Pointer(&enable)), &enableSize); err != nil {
			syscall.RegCloseKey(h)
			continue
		}
		if enable == 0 {
			syscall.RegCloseKey(h)
			continue
		}
		var server [256]uint16
		var serverSize uint32 = uint32(unsafe.Sizeof(server))
		if err := syscall.RegQueryValueEx(h, syscall.StringToUTF16Ptr("ProxyServer"), nil, nil, (*byte)(unsafe.Pointer(&server[0])), &serverSize); err != nil {
			syscall.RegCloseKey(h)
			continue
		}
		syscall.RegCloseKey(h)
		proxy := syscall.UTF16ToString(server[:])
		// Handle "host:port" or "http=host:port;https=host:port" format.
		if strings.Contains(proxy, ";") {
			for _, part := range strings.Split(proxy, ";") {
				parts := strings.SplitN(part, "=", 2)
				if len(parts) == 2 && (parts[0] == "http" || parts[0] == "https") {
					proxy = parts[1]
					break
				}
			}
		}
		if proxy != "" {
			os.Setenv("HTTPS_PROXY", proxy)
			os.Setenv("HTTP_PROXY", proxy)
		}
		return
	}
}
