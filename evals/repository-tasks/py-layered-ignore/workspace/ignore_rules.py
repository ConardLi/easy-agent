import fnmatch


def ignored(path, is_dir, sources):
    return any(fnmatch.fnmatch(path, rule) for _, lines in sources for rule in lines)
