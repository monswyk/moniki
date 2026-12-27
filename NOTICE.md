# NOTICE

Copyright (C) 2026 Monswyk AG

Moniki is licensed under the GNU Affero General Public License, version 3 only
(SPDX: AGPL-3.0-only). The full license text is the `LICENSE` file of this
repository. The owner decided the change on 27 December 2026; it applies from
version 0.2.15.

## History

All Moniki versions up to and including 0.2.14 were published under the MIT
license. Its complete text, including the copyright line, was:

    MIT License

    Copyright (c) 2026 Monswyk AG

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## Additional permission under section 7 of the AGPL-3.0

The author grants the additional permission to combine and distribute Moniki
with bpmn-js and its ecosystem (bpmn-js, bpmn-moddle, diagram-js and related
packages) provided under the bpmn.io license (MIT license text plus one
condition), and to convey the resulting work under the terms of AGPL-3.0-only
for Moniki and the bpmn.io license for those components. The permission is
subject to the bpmn.io condition: the bpmn.io watermark and link shown inside
rendered diagrams stay unchanged, fully visible and not overlapped.

## Third-party licenses

Moniki ships third-party components under their own licenses. The generated
list of all production dependencies with names, versions and license texts is
part of every build output (`dist/web/licenses.txt`) and served by a running
instance at `/licenses.txt`. The production dependency set is checked against
the AGPL-compatibility rules in `docs/rules/hermes-rules.md` rule h by
`scripts/check-licenses.ts` (part of `npm run gate`).
