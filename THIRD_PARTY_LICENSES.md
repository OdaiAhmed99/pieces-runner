# Third-party licenses

## Activepieces

pieces-runner uses code from [Activepieces](https://github.com/activepieces/activepieces):

- `src/oauth/oauth2.ts` is ported from the Activepieces API server and shared package
  (the source files, tag and commit are listed in the file header).
- `scripts/build.sh` builds the Activepieces engine and the selected pieces from a pinned ref.
  The built files (`engine/`, `pieces/`) and the Docker image contain that code.

Only MIT-licensed parts of Activepieces are used. Nothing comes from `packages/ee/` or
`packages/server/api/src/app/ee/`, which are under the separate Activepieces Enterprise License.
The build also copies the `LICENSE` file of the pinned ref to `engine/ACTIVEPIECES-LICENSE`.

The Activepieces license at the pinned ref (0.91.0, commit
da4410d1bf6212054e55805a98d566ff1b9310b2), reproduced in full:

```
Copyright (c) 2020-2024 Activepieces Inc.

Portions of this software are licensed as follows:

* All content that resides under the "packages/ee/" and "packages/server/api/src/app/ee" directory of this repository, if that directory exists, is licensed under the license defined in packages/ee/LICENSE
* All third party components incorporated into the Activepieces Inc Software are licensed under the original license provided by the owner of the applicable component.
* Content outside of the above mentioned directories or restrictions above is available under the "MIT Expat" license as defined below.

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
```

## Piece dependencies

Piece bundles inline third-party npm packages, each under its own license. Run a license
checker over `pieces/` after a build if you redistribute the image.
