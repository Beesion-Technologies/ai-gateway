// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = class ISpan {
    setAttribute(key, value)      { return this; }
    setStatus(code)               { return this; }  // 'OK' | 'ERROR'
    recordException(err)          { return this; }
    addEvent(name, attributes)    { return this; }
    end()                         {}
}