# Changelog

## 1.0.0

First release.

- Reusable workflow `eas-dev-client.yml`: parallel EAS updates and fingerprint-reused dev client builds (iOS, Android, iOS simulator), one PR comment, optional deployments, Sentry sourcemaps and Discord notifications.
- Composite actions: `setup`, `fingerprint-build`, `wait-for-build`, `platform-update`, `pr-comment`, `web-preview`, `failure-info`.
- The PR comment supports any number of apps and web previews, a configurable marker and app order, and converges on one comment when several workflows create it at once.
