# Device previews

The README and verification pages use original hand-held iPhone-style and two-hand MacBook-style photographic mockups of StationPulse. The device-photo plates were generated for this project; actual Chromium screenshots are deterministically placed into the screen area without stretching, cropping, retyping or inventing UI. The devices and hands are illustrative, not photographs of actual hardware, official Apple product assets, native iOS/macOS apps, physical-device certification or production footage. All records and identities on the screens are synthetic.

## Source captures and previews

| Workspace | Photographic preview | Unframed Chromium capture | Earlier 3D render |
|---|---|---|---|
| Battery allocation | [Laptop](assets/photo-battery-allocation.webp) | [Desktop PNG](assets/current/battery-allocation-1440.png) | [3D](assets/device-battery-allocation.webp) |
| Battery custody | [Phone](assets/photo-battery-custody.webp) | [Mobile PNG](assets/current/battery-custody-393x744.png) | [3D](assets/device-battery-custody.webp) |
| Guided demo, opened | [Phone](assets/photo-guided-demo-mobile.webp) | [Mobile PNG](assets/current/guided-demo-393x744.png) | [3D](assets/device-guided-demo-mobile.webp) |
| Guided demo, activated | [Laptop](assets/photo-guided-demo-desktop.webp) | [Desktop PNG](assets/current/guided-demo-activated-1440.png) | [3D](assets/device-guided-demo-desktop.webp) |
| Organization sign-in | [Phone](assets/photo-organization-login.webp) | [Mobile PNG](assets/current/organization-login-393x744.png) | [3D](assets/device-organization-login.webp) |
| Organization Operations | [Laptop](assets/photo-organization-ops.webp) | [Desktop PNG](assets/current/organization-ops-1440.png) | [3D](assets/device-organization-ops.webp) |
| Station Partner | [Laptop](assets/photo-partner.webp) | [Desktop PNG](assets/current/partner-1440.png) | [3D](assets/device-partner.webp) |

## Capture and composition verification

- Desktop inputs remain the unchanged 1440 × 900 browser captures of UI merge `fb0c8c7`. The three new phone inputs use the same application tree on `efbaaf4` at a 393 × 744 usable browser viewport, allowing the illustrative top and bottom safe areas to remain outside app content. Prior 393 × 852 captures and historical verification screenshots remain untouched.
- Fresh 393 × 744 browser checks passed all four role views, guided demo, battery workflows and organization login/role restrictions, with no page overflow or sampled text-contrast failure. The sign-in screenshot contains no credentials.
- The 1122 × 1402 phone plate and 1536 × 1024 laptop plate use original generated hardware photography; exact source screenshots were uniformly resampled to 522 × 988 and 1008 × 630 respectively. The entire source viewport fits within the active screen, with one-pixel horizontal phone padding and eight-pixel vertical laptop padding to preserve aspect ratio.
- Detected screen masks cover 99.998% of the fitted phone rectangle and 100% of the fitted laptop rectangle. No device hardware or hands overlap app content; no active green-key background remains. Lossless WebP exports are pixel-identical to the final composites. Original raw screenshots are available above for pixel-level inspection.
- The earlier Blender 4.5 LTS renders and their original verification evidence remain available; [interface verification](INTERFACE-VERIFICATION.md), [demo verification](DEMO-VERIFICATION.md), [organization verification](ORGANIZATION-VERIFICATION.md) and [three-track verification](THREE-TRACKS.md) still describe their original measured revisions.

The presentation assets do not change any application behavior, safety gate or production-readiness claim.
