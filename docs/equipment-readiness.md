# Equipment assurance and independent operational approval

**Status: BLOCKED.** StationPulse operates exclusively on synthetic data and has no equipment adapter or physical actuation capability. Its local safety and closure tests demonstrate that the programmed simulation rules are enforced; they do not certify electrical, mechanical, thermal, software or operational safety of real equipment.

## Certification scope is an independent decision

The jurisdiction, equipment model, firmware, installation context, compatibility scope, duty conditions and applicable requirements for an organization have not been provided. A competent independent assessor and the relevant authorities must determine the applicable conformity route. No single standard, certificate or test count can be assumed to cover the whole installation.

Primary reference starting points:

- [IEC 62840-1:2025 — Electric vehicle battery swap system, general and guidance](https://webstore.iec.ch/en/publication/66398): battery-swap system scope and terminology.
- [IEC 62840-2:2025 — Electric vehicle battery swap system, safety requirements](https://webstore.iec.ch/en/publication/66390): a battery-swap safety standard to discuss with the competent assessor. Its applicability and required edition must be determined for the actual jurisdiction and system.
- [ISO — Certification](https://www.iso.org/certification.html): certification entails independent third-party written assurance. ISO itself is not the certifying body.
- [NIST Cybersecurity Framework 2.0](https://www.nist.gov/publications/nist-cybersecurity-framework-csf-20): governance and cybersecurity risk management reference for the organization; not an equipment safety certificate.

These are source links for scope selection, not approval criteria or instructions for physical tests. Do not perform equipment work based on this repository's fictional thresholds or fixture results.

## Evidence handoff for the owner

| Stage | Accountable party | Evidence required outside this repository | Acceptance boundary |
|---|---|---|---|
| Scope and requirements | Organization safety owner and competent assessor | Inventory of equipment/firmware, installation and intended use, jurisdiction and applicability decision; requirements-to-evidence matrix | Assessor confirms that scope and requirements cover the actual proposed installation. |
| Independent assessment | Competent independent assessment/certification body with appropriate recognized scope | Evidence of assessor competence and impartiality, applicable accreditation scope, controlled assessment report and certificate or other applicable conformity evidence | Issuer and relevant authoritative register confirm authenticity, status, exact scope and current validity. Open findings and restrictions are explicitly reviewed. |
| Change control | Organization engineering and safety owners | Versioned hardware/software/configuration inventory, approved changes, incident and maintenance process, documented residual risk and assessment restrictions | Changes affecting conformity are referred to the assessor; stale evidence cannot be reused for a different setup. |
| Operational sign-off | Authorized organization operational owner, separate from evidence generation | Approved operating scope and accountable approval record referencing the validated assessment, limitations, emergency response and rollback/recovery arrangements | A human owner explicitly decides whether and under what restrictions the installation may operate; a certificate alone is insufficient. |
| Deployment review | Security, operations and safety reviewers | Security and privacy review, verified personnel authorization, backup/restore and incident drills, real deployment evidence, documented monitoring and operating acceptance | Independent review and owner authorization precede any integration or rollout. |

Do not enter actual equipment serial numbers, operator identity details, secrets, certificate files, raw report contents or customer data into demo fixtures or GitHub. Store the authoritative evidence under the organization's access-controlled document retention policy. Verify issuer authenticity using independently obtained authorized channels, and track scope, dates and status including expiry or withdrawal. A file hash detects content changes against a trusted reference; it does not establish who issued a file or whether its claims are true. Any uncertainty, invalid evidence or open finding remains a blocker.

## Read-only evidence index

The shipped [equipment-readiness example](equipment-readiness.example.json) contains 18 intentionally blank metadata slots. It is only an index to private reviewed artifacts, not a certificate or safety declaration.

```bash
node scripts/check-equipment-readiness.mjs
```

Expected exit code is **1**: `BLOCKED_INDEPENDENT_REVIEW_REQUIRED` with `index_status: "incomplete"`, the missing field names, and explicit false values for certificate verification, assessor independence, operational approval, equipment capability and production readiness.

For a future private review, copy the example into an access-controlled directory **outside the repository and public asset directory**, give it owner-only access, and replace relevant null values with opaque evidence references. Only the competent assessor and authorized owner can validate the underlying records.

```bash
node scripts/check-equipment-readiness.mjs --evidence /private/path/equipment-index.json
```

The checker reads at most 32 KiB from one unaliased regular UTF-8 JSON file. Fields and sections are exact; duplicate or unrecognized fields are refused. References are bounded opaque identifiers (not URLs, passwords or raw document contents). Digests are lowercase SHA-256 hex; date metadata uses UTC calendar dates `YYYY-MM-DD`. The checker surfaces absent fields and inconsistent or expired dates. It does not read the linked records, connect to issuers, verify signatures, confirm assessor independence, query registers, access equipment or authorize any action.

| Exit | Meaning |
|---|---|
| 1 | Valid index shape; safety readiness remains blocked pending independent verification and separate human approval. Even a fully populated index remains `metadata-complete-unverified` unless inconsistent date metadata is flagged. |
| 2 | Invalid arguments or missing, malformed, aliased, oversized, public-path, duplicate-key or otherwise invalid evidence index. No evidence values are printed. |

There is intentionally no success or certification exit code. A syntactically complete JSON file, forged approval Boolean, hash, test output or report is never treated as an independent certificate. The index is read-only and disconnected from runtime permissions. It cannot enable real equipment or remove an authorization barrier.

## Verification and unresolved dependencies

Run:

```bash
node --test test/equipment-readiness.test.js
```

The tests use only fabricated opaque references, hashes and dates. They verify blank/incomplete, expired, complete-but-unverified, malformed, duplicate-key, forged-pass, path alias and oversized input behavior. They are not conformity evidence. Authentic certificate identity, accreditation and coverage, applicable jurisdictional obligations, physical safety validation, genuine operational approval and production deployment remain outside this repository.
