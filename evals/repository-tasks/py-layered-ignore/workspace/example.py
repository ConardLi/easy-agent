from ignore_rules import ignored

print(ignored("src/build/a.o", False, [("", ["build/"]), ("src", ["!build/"])]))
