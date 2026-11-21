# Cross-Device Drop

Final project for CSCI 4345 Computer Networks. 

## Purpose

Cross-Device Drop is a browser app for sharing files, photos, and text between Windows, macOS, Android, and iPadOS on the same Wi-Fi. Open the same link on both devices to share without installing an app or creating an account.

## How it works

A Node.js WebSocket server introduces nearby devices and relays connection setup messages. Once connected, the browsers send data directly over an encrypted WebRTC DataChannel. The receiver checks each file's integrity with SHA-256.

## Class concepts

- **Client–server and peer-to-peer.** WebSockets handle discovery and signaling. WebRTC carries files and text between peers.
- **IP addressing and NAT.** Discovery groups devices by shared public IPv4 address or IPv6 subnet. ICE tests available paths, and STUN helps discover public-facing addresses.
- **Reliable transport over UDP.** The DataChannel uses SCTP over DTLS over UDP for reliable, ordered, encrypted delivery.
- **Chunking and flow control.** Files are sent in 16 KB chunks. The sender pauses when its buffer fills and resumes as the buffer drains.
- **Integrity and packet analysis.** SHA-256 checks the received file. Wireshark shows the connection setup and encrypted traffic between devices.

**Status:** In development.
