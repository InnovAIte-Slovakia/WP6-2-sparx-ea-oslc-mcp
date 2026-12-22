# Third-party notices

ea-mcp is published under its own licence ([LICENSE.md](LICENSE.md)). It uses the third-party
components below, each under its own licence. None of them is modified. The licence texts travel
with each package (`node_modules/<package>/LICENSE`, the Python package metadata, the Debian
package copyright files); the DejaVu font licence, which asks to accompany the fonts, is
reproduced in full at the end of this file.

Sparx Systems, Enterprise Architect and Pro Cloud Server are trademarks of Sparx Systems Pty Ltd.
This project is not affiliated with, endorsed, supported or certified by Sparx Systems, and
contains no Sparx software. See the README, "Sparx Systems: trademarks and direct database access".

## Server (Node.js runtime dependencies, `package.json`)

| Component | Version | Licence | Note |
|---|---|---|---|
| @modelcontextprotocol/sdk | 1.27.1 | MIT | |
| @resvg/resvg-wasm | 2.6.2 | MPL-2.0 | file-level copyleft; used unmodified |
| axios | 1.13.6 | MIT | |
| d3-force | 3.0.0 | ISC | |
| dagre | 0.8.5 | MIT | |
| dejavu-fonts-ttf | 2.37.3 | Bitstream Vera Fonts licence, Arev Fonts licence; DejaVu changes public domain | the fonts ship with the server for diagram previews; licence below |
| dotenv | 17.3.1 | BSD-2-Clause | |
| elkjs | 0.12.0 | EPL-2.0 OR GPL-3.0-or-later | used under EPL-2.0, unmodified |
| fast-xml-builder | 1.1.4 | MIT | |
| fast-xml-parser | 5.5.8 | MIT | |
| graphlib | 2.1.8 | MIT | |
| mongodb | 7.5.0 | Apache-2.0 | optional knowledge-base provider |
| mssql | 12.2.1 | MIT | |
| neo4j-driver | 6.2.0 | Apache-2.0 | |
| pino | 10.3.1 | MIT | |
| pino-pretty | 13.1.3 | MIT | |
| zod | 4.3.6 | MIT | |
| @types/mssql | 9.1.9 | MIT | type definitions only |

Their own dependencies are under permissive licences (MIT, ISC, BSD, Apache-2.0);
`npm ls --omit=dev --all` lists them.

## Container image (`Dockerfile`)

The image is built from `oven/bun` (Debian) and installs, from Debian and PyPI:

| Component | Licence | Note |
|---|---|---|
| Bun | MIT | runtime of the base image |
| Python 3 | PSF-2.0 | runs the SQL Server bridge |
| unixODBC | LGPL-2.1 | ODBC driver manager, dynamically linked |
| FreeTDS (`tdsodbc`, `freetds-bin`) | LGPL-2.0 | SQL Server driver, dynamically linked |
| pyodbc | MIT | |

No built image is distributed with this repository; whoever builds and distributes an image
distributes these components under their licences (see `/usr/share/doc/*/copyright` in the image).

## Services used over the network

Neo4j (Community Edition, GPL-3.0) runs as a separate service that ea-mcp reaches over Bolt; it is
not linked into ea-mcp. `docker-compose.yml` pulls the official image.

## Modelling assistant (`assistant/`)

| Component | Licence |
|---|---|
| FastAPI | MIT |
| Uvicorn | BSD-3-Clause |
| pydantic-settings | MIT |
| LangChain, LangGraph, langchain-openai, langchain-mcp-adapters | MIT |
| jsonschema | MIT |
| HTTPX | BSD-3-Clause |
| React, React DOM | MIT |
| react-markdown, remark-gfm | MIT |
| @tabler/icons-webfont | MIT |

The full lists are in `assistant/api/pyproject.toml` and `assistant/web/package.json`.

## Methodology sources in the knowledge base

ArchiMate 3.1 and TOGAF 10 are standards of The Open Group, used under its terms and not
redistributed here; the seed files hold own-words encodings with references. The C4 model
(c4model.com, Simon Brown) is licensed CC BY 4.0; the seed files carry the attribution. Details:
[docs/KNOWLEDGE-BASE.md](docs/KNOWLEDGE-BASE.md).

## DejaVu fonts licence

```
Fonts are (c) Bitstream (see below). DejaVu changes are in public domain.
Glyphs imported from Arev fonts are (c) Tavmjong Bah (see below)


Bitstream Vera Fonts Copyright
------------------------------

Copyright (c) 2003 by Bitstream, Inc. All Rights Reserved. Bitstream Vera is
a trademark of Bitstream, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of the fonts accompanying this license ("Fonts") and associated
documentation files (the "Font Software"), to reproduce and distribute the
Font Software, including without limitation the rights to use, copy, merge,
publish, distribute, and/or sell copies of the Font Software, and to permit
persons to whom the Font Software is furnished to do so, subject to the
following conditions:

The above copyright and trademark notices and this permission notice shall
be included in all copies of one or more of the Font Software typefaces.

The Font Software may be modified, altered, or added to, and in particular
the designs of glyphs or characters in the Fonts may be modified and
additional glyphs or characters may be added to the Fonts, only if the fonts
are renamed to names not containing either the words "Bitstream" or the word
"Vera".

This License becomes null and void to the extent applicable to Fonts or Font
Software that has been modified and is distributed under the "Bitstream
Vera" names.

The Font Software may be sold as part of a larger software package but no
copy of one or more of the Font Software typefaces may be sold by itself.

THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF COPYRIGHT, PATENT,
TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL BITSTREAM OR THE GNOME
FOUNDATION BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, INCLUDING
ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL DAMAGES,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF
THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM OTHER DEALINGS IN THE
FONT SOFTWARE.

Except as contained in this notice, the names of Gnome, the Gnome
Foundation, and Bitstream Inc., shall not be used in advertising or
otherwise to promote the sale, use or other dealings in this Font Software
without prior written authorization from the Gnome Foundation or Bitstream
Inc., respectively. For further information, contact: fonts at gnome dot
org.

Arev Fonts Copyright
------------------------------

Copyright (c) 2006 by Tavmjong Bah. All Rights Reserved.

Permission is hereby granted, free of charge, to any person obtaining
a copy of the fonts accompanying this license ("Fonts") and
associated documentation files (the "Font Software"), to reproduce
and distribute the modifications to the Bitstream Vera Font Software,
including without limitation the rights to use, copy, merge, publish,
distribute, and/or sell copies of the Font Software, and to permit
persons to whom the Font Software is furnished to do so, subject to
the following conditions:

The above copyright and trademark notices and this permission notice
shall be included in all copies of one or more of the Font Software
typefaces.

The Font Software may be modified, altered, or added to, and in
particular the designs of glyphs or characters in the Fonts may be
modified and additional glyphs or characters may be added to the
Fonts, only if the fonts are renamed to names not containing either
the words "Tavmjong Bah" or the word "Arev".

This License becomes null and void to the extent applicable to Fonts
or Font Software that has been modified and is distributed under the 
"Tavmjong Bah Arev" names.

The Font Software may be sold as part of a larger software package but
no copy of one or more of the Font Software typefaces may be sold by
itself.

THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL
TAVMJONG BAH BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.

Except as contained in this notice, the name of Tavmjong Bah shall not
be used in advertising or otherwise to promote the sale, use or other
dealings in this Font Software without prior written authorization
from Tavmjong Bah. For further information, contact: tavmjong @ free
. fr.

TeX Gyre DJV Math
-----------------
Fonts are (c) Bitstream (see below). DejaVu changes are in public domain.

Math extensions done by B. Jackowski, P. Strzelczyk and P. Pianowski
(on behalf of TeX users groups) are in public domain.

Letters imported from Euler Fraktur from AMSfonts are (c) American
Mathematical Society (see below).
Bitstream Vera Fonts Copyright
Copyright (c) 2003 by Bitstream, Inc. All Rights Reserved. Bitstream Vera
is a trademark of Bitstream, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of the fonts accompanying this license (“Fonts”) and associated
documentation
files (the “Font Software”), to reproduce and distribute the Font Software,
including without limitation the rights to use, copy, merge, publish,
distribute,
and/or sell copies of the Font Software, and to permit persons  to whom
the Font Software is furnished to do so, subject to the following
conditions:

The above copyright and trademark notices and this permission notice
shall be
included in all copies of one or more of the Font Software typefaces.

The Font Software may be modified, altered, or added to, and in particular
the designs of glyphs or characters in the Fonts may be modified and
additional
glyphs or characters may be added to the Fonts, only if the fonts are
renamed
to names not containing either the words “Bitstream” or the word “Vera”.

This License becomes null and void to the extent applicable to Fonts or
Font Software
that has been modified and is distributed under the “Bitstream Vera”
names.

The Font Software may be sold as part of a larger software package but
no copy
of one or more of the Font Software typefaces may be sold by itself.

THE FONT SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF COPYRIGHT, PATENT,
TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL BITSTREAM OR THE GNOME
FOUNDATION
BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, INCLUDING ANY GENERAL,
SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, WHETHER IN AN
ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF THE USE OR
INABILITY TO USE
THE FONT SOFTWARE OR FROM OTHER DEALINGS IN THE FONT SOFTWARE.
Except as contained in this notice, the names of GNOME, the GNOME
Foundation,
and Bitstream Inc., shall not be used in advertising or otherwise to promote
the sale, use or other dealings in this Font Software without prior written
authorization from the GNOME Foundation or Bitstream Inc., respectively.
For further information, contact: fonts at gnome dot org.

AMSFonts (v. 2.2) copyright

The PostScript Type 1 implementation of the AMSFonts produced by and
previously distributed by Blue Sky Research and Y&Y, Inc. are now freely
available for general use. This has been accomplished through the
cooperation
of a consortium of scientific publishers with Blue Sky Research and Y&Y.
Members of this consortium include:

Elsevier Science IBM Corporation Society for Industrial and Applied
Mathematics (SIAM) Springer-Verlag American Mathematical Society (AMS)

In order to assure the authenticity of these fonts, copyright will be
held by
the American Mathematical Society. This is not meant to restrict in any way
the legitimate use of the fonts, such as (but not limited to) electronic
distribution of documents containing these fonts, inclusion of these fonts
into other public domain or commercial font collections or computer
applications, use of the outline data to create derivative fonts and/or
faces, etc. However, the AMS does require that the AMS copyright notice be
removed from any derivative versions of the fonts which have been altered in
any way. In addition, to ensure the fidelity of TeX documents using Computer
Modern fonts, Professor Donald Knuth, creator of the Computer Modern faces,
has requested that any alterations which yield different font metrics be
given a different name.

$Id$
```
