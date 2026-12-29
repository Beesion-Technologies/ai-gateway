# Security Policy

Beesion AI Gateway is an AI gateway that typically handles API keys, model provider credentials and request data. We take security reports seriously and appreciate responsible disclosure.

## Reporting a vulnerability

**Do not report security vulnerabilities through public GitHub issues, discussions or pull requests.**

Report privately through one of these channels:

- **GitHub private vulnerability reporting:** open the repository's **Security** tab and click **Report a vulnerability**.
- **Email:** info@beesion.com

Please include as much of the following as you can:

- a description of the vulnerability and its potential impact
- the affected version(s) and configuration
- steps to reproduce, or a proof of concept
- any suggested fix or mitigation

## What to expect

| Step | Target time |
|---|---|
| Acknowledgement of your report | 3 business days |
| Initial assessment and severity rating | 10 business days |
| Fix or mitigation for confirmed critical issues | As soon as possible, typically within 30 days |

We will keep you informed of progress, and we will credit you in the release notes when the fix is published unless you prefer to remain anonymous.

Please give us a reasonable time to release a fix before disclosing the issue publicly. We aim to coordinate public disclosure with you.

## Supported versions

| Version | Supported |
|---|---|
| Latest minor release | ✅ |
| Previous minor release | ✅ Security fixes only |
| Older releases | ❌ |
| `@beesion/ai` (the former package, 1.x) | ❌ |

## Scope

In scope:

- the Beesion AI Gateway source code in this repository
- the `@beesionllc/ai-gateway` package published on npmjs.org
- official container images and release artifacts

Out of scope:

- vulnerabilities in third-party LLM providers or their APIs
- issues that require a compromised host or administrator credentials
- denial of service through volumetric traffic
- deployments that ignore the security guidance in the documentation

## Safe harbor

We will not pursue legal action against researchers who act in good faith, follow this policy, avoid privacy violations and service disruption, and do not access or modify data that isn't their own.
