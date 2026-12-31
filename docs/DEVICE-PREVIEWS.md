# Device previews

These iPhone-style and MacBook-style 3D mockups are presentation assets based on actual Chromium captures of the merged local web UI, commit `fb0c8c7b9f07d21048824c0c3fbafb0c65d26ec7`. No UI text, state or data was invented for the device screens. All station, battery and actor records are synthetic. The browser runs locally, not as a native iOS or macOS application; the device renders are not evidence of physical-device testing, hardware integration or production readiness.

## Source captures

| Workspace | Device preview | Unframed Chromium capture |
|---|---|---|
| Battery allocation | [Laptop](assets/device-battery-allocation.webp) | [Desktop PNG](assets/current/battery-allocation-1440.png) |
| Battery custody | [Phone](assets/device-battery-custody.webp) | [Mobile PNG](assets/current/battery-custody-393.png) |
| Guided demo, opened | [Phone](assets/device-guided-demo-mobile.webp) | [Mobile PNG](assets/current/guided-demo-393.png) |
| Guided demo, activated | [Laptop](assets/device-guided-demo-desktop.webp) | [Desktop PNG](assets/current/guided-demo-activated-1440.png) |
| Organization sign-in | [Phone](assets/device-organization-login.webp) | [Mobile PNG](assets/current/organization-login-393.png) |
| Organization Operations | [Laptop](assets/device-organization-ops.webp) | [Desktop PNG](assets/current/organization-ops-1440.png) |
| Station Partner | [Laptop](assets/device-partner.webp) | [Desktop PNG](assets/current/partner-1440.png) |

The rendered device previews use lossless WebP to reduce documentation download size; the underlying captures are unchanged PNG files. The new unframed phone captures are 393 × 852 pixels and desktop captures are 1440 × 900 pixels. They are stored separately from the original evidence files, which remain unchanged. The original [interface verification](INTERFACE-VERIFICATION.md), [demo verification](DEMO-VERIFICATION.md), [organization verification](ORGANIZATION-VERIFICATION.md) and [three-track verification](THREE-TRACKS.md) still describe their original measured revisions; the refreshed images do not replace those historical test results.

## Capture and rendering verification

- Chromium browser checks ran against the merged UI at 393 × 852 and 1440 × 900: eight role/viewport cells, two guided demo activations, two battery workflow scenarios and two authenticated organization scenarios passed. No horizontal page overflow, unnamed controls or sampled contrast failures were recorded.
- The seven raw screenshots above were captured from isolated synthetic browser fixtures; the organization sign-in screen used blank credentials.
- Device geometry was rendered locally in Blender 4.5 LTS with the original capture as the screen texture, neutral studio lighting and camera framing that keeps the entire device and screen visible. No UI element was drawn over the capture. A second render corrected the initial enclosure framing; the final images were inspected for readable text and complete device boundaries.
- These are illustrative device models, not photographs, official Apple product assets, or an assertion of native-device certification.
