#!/bin/sh
# Builds the device program for every system it runs on, into device/bin, named as Node names systems:
# superpi-device-<linux|darwin|windows>-<x64|arm64>[.exe]. Needs Go, which `npm run build:device` takes from Docker.
set -eu
cd "$(dirname "$0")"
go vet ./...
go test ./...
for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64 windows/arm64; do
  os=${target%/*} arch=${target#*/}
  case $arch in amd64) name=x64 ;; *) name=$arch ;; esac
  case $os in windows) ext=.exe ;; *) ext= ;; esac
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w -X main.version=${VERSION:-dev}" -o "bin/superpi-device-$os-$name$ext" .
done
