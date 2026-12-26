def plan(old, new, changed):
    return sorted(name for name in changed if name in new)
