"""Keep console output clean.

* PyMuPDF: we import `pymupdf` (not the deprecated `fitz`), so its FutureWarning never fires.
* requests: emits RequestsDependencyWarning when the installed chardet / charset_normalizer
  versions are outside the range it was tested with. That is an environment issue, not ours;
  `python main.py doctor` reports it with the fix. Here we only silence that one warning.
"""
import warnings


def install():
    warnings.filterwarnings("ignore", message=r".*doesn't match a supported version!",
                            module=r"requests(\..*)?")
    warnings.filterwarnings("ignore", message=r".*doesn't match a supported version!")


def dependency_report() -> dict:
    """Versions behind requests' compatibility warning, with the suggested fix."""
    from importlib import metadata
    out = {}
    for pkg in ("requests", "urllib3", "chardet", "charset-normalizer", "pymupdf"):
        try:
            out[pkg] = metadata.version(pkg)
        except metadata.PackageNotFoundError:
            out[pkg] = None
    issues = []
    if out.get("chardet") and int(out["chardet"].split(".")[0]) >= 6:
        issues.append("chardet >= 6 is newer than requests supports: "
                      "python -m pip uninstall -y chardet  (requests falls back to charset-normalizer)")
    if out.get("charset-normalizer") and int(out["charset-normalizer"].split(".")[0]) < 3:
        issues.append("charset-normalizer is old: python -m pip install -U charset-normalizer")
    out["issues"] = issues
    return out
