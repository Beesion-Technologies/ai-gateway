# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
"""
Prints the third-party notices of a Python image: every installed package, with its license files.
Run while building the image, so they always match what it contains. It fails if a package has a
license that the project does not allow (see CONTRIBUTING.md).

Usage: python-notices.py <file with the notice of the model>
"""
import re
import sys
import sysconfig
from importlib.metadata import distributions

LICENSE_FILE = re.compile(r"(^|/)(licen[cs]es?|copying|notice|authors)[^/]*$|\.dist-info/licenses/", re.I)
NOT_ALLOWED = re.compile(r"\bA?GPL|(?<!Lesser )General Public License|Affero|SSPL|BUSL|Elastic License|Commons Clause", re.I)
LINE = "=" * 80


def license_of(meta):
    declared = meta.get("License-Expression")
    if declared:
        return declared
    classifiers = [c.split("::")[-1].strip() for c in meta.get_all("Classifier") or [] if c.startswith("License ::")]
    # Some packages put the whole text in License.
    return ", ".join(classifiers) or (meta.get("License") or "").strip().split("\n")[0] or "not declared"


packages = sorted({d.metadata["Name"].lower(): d for d in distributions()}.items())
rejected = [f"{name}: {license_of(d.metadata)}" for name, d in packages if NOT_ALLOWED.search(license_of(d.metadata))]
if rejected:
    sys.exit("python-notices: license not allowed:\n  " + "\n  ".join(rejected))

print(f"{LINE}\nTHIRD-PARTY SOFTWARE NOTICES\n{LINE}\n")
print("This image includes the Python packages listed below, each one with its own license. They are")
print("provided \"AS IS\", without warranty of any kind, as stated in their licenses.\n")
print("The packages of the operating system (Debian) have their licenses in /usr/share/doc/*/copyright,")
print("and are not modified. Their source code is in the image with the same name and version, and the")
print("suffix \"-source\": docker.io/beesionllc/<image>:<version>-source\n")
print("The license of Python is in " + sysconfig.get_path("stdlib") + "/LICENSE.txt.\n")
print("Some packages include the runtime libraries of GCC (libgomp, libgfortran, libquadmath), under the")
print("GPL 3.0 with the GCC Runtime Library Exception: see /usr/share/doc/libgcc-s1/copyright and")
print("/usr/share/common-licenses/GPL-3. Their source code is in https://gcc.gnu.org/releases.html.\n")
with open(sys.argv[1], encoding="utf-8") as f:
    print(f.read())

for name, dist in packages:
    meta = dist.metadata
    print(f"{LINE}\n{meta['Name']} {dist.version}\nLicense: {license_of(meta)}")
    urls = [meta.get("Home-page")] + [u.split(",", 1)[-1].strip() for u in meta.get_all("Project-URL") or []]
    url = next((u for u in urls if u and u != "UNKNOWN"), None)
    if url:
        print(f"Project: {url}")
    print(LINE + "\n")
    files = [p for p in dist.files or [] if LICENSE_FILE.search(str(p)) and p.suffix not in (".py", ".pyc")]
    texts = [p.locate().read_text(encoding="utf-8", errors="replace").strip() for p in files if p.locate().is_file()]
    print("\n\n".join(texts) or "The package does not include the text of its license. That of Apache-2.0 is in the LICENSE file of this image;\nfor other licenses, see the notes at the start of this file or its project.", end="\n\n")
    if not texts:
        print(f"python-notices: {name} has no license file", file=sys.stderr)
