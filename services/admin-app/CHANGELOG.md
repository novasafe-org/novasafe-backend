# Changelog

## v1.1.15

### Changed

feat(auth): QR and app-code web login

## v1.1.14

### Changed

Add card color and isExpired fields

## v1.1.13

### Changed

feat(auth): forgot-password verify step, OTP email templates, and CI base fix

## v1.1.12

### Changed

feat(auth): password reset verify step and proof token

## v1.1.11

### Changed

Blog: enforce content.manage on DELETE /posts/:id

## v1.1.10

### Changed

fix(blog-images): read manual and service-account Drive uploads

## v1.1.9

### Changed

feat(blog-images): serve Drive images by post slug ({slug}.png)

## v1.1.8

### Changed

fix(admin-api): Google Drive health check and folder access scopes

## v1.1.7

### Changed

fix(admin-api): expose /api/v1/health/detailed for Mongo and media checks

## v1.1.6

### Changed

feat(admin-api): Google Drive plug-and-play blog media storage

## v1.1.5

### Changed

fix(admin-api): Lambda JSON body for blog POST + category upsert message

## v1.1.4

### Changed

fix(admin-api): clearer errors for blog API token and validation

## v1.1.3

### Changed

fix(ci): resolve Trivy failures on core and admin images

## v1.1.2

### Changed

AWS Lambda deploy workflows with VPS .env bundling

## v1.1.1

### Changed

Refactor backends for runtime-agnostic deployment

## v1.1.0

### Added

NS-55 Feature flag platform

All notable changes to the NovaSafe Admin API (`services/admin-app`) are documented here.

Release versions are managed automatically by [release-please](https://github.com/googleapis/release-please) from [Conventional Commits](https://www.conventionalcommits.org/).

## v1.0.0

### Added

- Initial production Admin API service
- `GET /version` build metadata endpoint
