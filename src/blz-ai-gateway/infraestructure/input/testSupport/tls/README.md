Throwaway TLS material for unit tests only (TransportSecurity.test.js): a test CA (its key was
discarded), a server certificate for localhost/127.0.0.1, a client certificate signed by that CA
(CN svc-client) and a self-signed "rogue" client certificate. Valid for 100 years. Never use
outside tests. Not shipped: build-js.cjs doesn't copy .crt/.key and package.json excludes testSupport/.
