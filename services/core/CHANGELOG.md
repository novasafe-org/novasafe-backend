# Changelog

## v1.1.61

### Changed

fix(subscriptions): accept RevenueCat TRANSFER webhooks

## v1.1.60

### Changed

feat(sharing): 2-day, 30-day, and never-expiring shares plus update-access

## v1.1.59

### Changed

fix(documents): accept list limit and offset for paging

## v1.1.58

### Changed

Issue short-lived NAS download grants

## v1.1.57

### Changed

fix(documents): reject JSON/HTML storage error bodies on download

## v1.1.56

### Changed

fix(auth): exempt QR status poll from auth rate limiter

## v1.1.55

### Changed

fix(auth): QR instant login with informational heads-up

## v1.1.54

### Changed

fix(auth): QR dual pushes and app-code-in-payload

## v1.1.53

### Changed

fix(auth): safe login pushes for app-code and device alerts

## v1.1.52

### Changed

fix(settings): sample CSV with two login rows

## v1.1.51

### Changed

fix(settings): CSV export/import for items, cards, documents

## v1.1.50

### Changed

Add appPackage for autofill app linking

## v1.1.49

### Changed

Expose NAS base URL and access token in documents list response

## v1.1.48

### Changed

Harden document download flow and add deep NAS diagnostics

## v1.1.47

### Changed

Fix document download 500 path and harden NAS proxy response handling

## v1.1.46

### Changed

Harden share corner cases and delete cleanup

## v1.1.45

### Changed

Fix document folder uploads + shared card/document access

## v1.1.44

### Changed

Document folder rename/delete + document shares

## v1.1.43

### Changed

fix(documents): mkdir on NAS when creating a document folder

## v1.1.42

### Changed

feat(documents): nested document folders under NAS documents/

## v1.1.41

### Changed

Add card color and isExpired fields

## v1.1.40

### Changed

fix(devices): live-approver check + email OTP fallback

## v1.1.39

### Changed

fix(devices): unstick allow-login when no live approver

## v1.1.38

### Changed

fix(devices): unblock mobile-api boot — trustTokenHash index

## v1.1.37

### Changed

feat(auth): device fingerprinting and silent session resume scaffold

## v1.1.36

### Changed

fix(devices): soft-delete list filter and Not-me rejection path

## v1.1.35

### Changed

feat(devices): revoke all sessions and remove all devices

## v1.1.34

### Changed

feat(devices): new-device login consent (pending trust + It's me / Not me)

## v1.1.33

### Changed

feat(cards): Cards v1 backend — APIs, encryption, share

## v1.1.32

### Changed

feat(devices): login limits and FCM push alerts

## v1.1.31

### Changed

Add web email account deletion for the landing page.

## v1.1.30

### Changed

feat(subscriptions): Free/Pro slot limits and plan gates

## v1.1.29

### Changed

feat(auth): mobile dual-token sessions with rotation, step-up, and attestation

## v1.1.28

### Changed

fix: set hasLinkedAuthenticator on dashboard items for recently-used 2FA

## v1.1.27

### Changed

fix(sharing): include revoked shares in received list

## v1.1.26

### Changed

fix(authenticator): cascade soft-delete for linked 2FA and vault items

## v1.1.25

### Changed

fix(authenticator): fix backfill TypeScript error breaking Lambda CI

## v1.1.24

### Changed

fix(authenticator): backfill vault MFA into list so screen is not empty

## v1.1.23

### Changed

fix(authenticator): restore Lambda cold start (partial index)

## v1.1.22

### Changed

feat: authenticator module, appFreeOverride limits, and revoked share access

## v1.1.21

### Changed

feat: appFreeOverride free limits and revoked share ACCESS_REVOKED enforcement

## v1.1.20

### Changed

feat(vault): item attachments NAS storage and documents delete harden

## v1.1.19

### Changed

fix(vault): persist MFA secret on item update

## v1.1.18

### Changed

feat(sharing): include revoked shares in sent list

## v1.1.17

### Changed

fix: share create 500 and invite emails

## v1.1.16

### Changed

feat(sharing): vault item sharing APIs for mobile Shared flow

## v1.1.15

### Changed

fix(documents): resolve upload MIME from filename when generic

## v1.1.14

### Changed

fix(ci): exclude *.test.ts from core tsc and drop import.meta

## v1.1.13

### Changed

feat(documents): NAS-backed storage and document update APIs

## v1.1.12

### Changed

feat(folders): persist folder color as hex

## v1.1.11

### Changed

feat(folders): flat vault folders and item folder APIs

## v1.1.10

### Changed

feat(auth): forgot password API, branded OTP emails, and UX hardening

## v1.1.9

### Changed

feat(auth): password reset verify step and proof token

## v1.1.8

### Changed

feat(auth): Google login vs register vs link (no email auto-merge)

## v1.1.7

### Changed

feat(auth): Google OAuth login flow — no auto signup

## v1.1.6

### Changed

feat(admin-api): Google Drive blog image proxy

## v1.1.5

### Changed

Service accounts and API tokens for blog automation

## v1.1.4

### Changed

Fix Mongoose schemas for esbuild Lambda bundles

## v1.1.3

### Changed

Auto-deploy mobile-api Lambda on master push

## v1.1.2

### Changed

Fix mobile-api Lambda: esbuild-only zip (no node_modules)

## v1.1.1

### Changed

Fix Lambda packaging: serverless-express in prod dependencies

## v1.1.0

### Added

NS-55 Feature flag platform

All notable changes to the NovaSafe Mobile API (`services/core`) are documented here.

Release versions are managed automatically by [release-please](https://github.com/googleapis/release-please) from [Conventional Commits](https://www.conventionalcommits.org/).

## v1.0.0

### Added

- Initial production Mobile API service
- `GET /version` build metadata endpoint
