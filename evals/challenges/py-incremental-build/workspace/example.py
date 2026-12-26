from buildplan import plan

print(plan({"app": ["lib"], "lib": ["schema"]}, {"app": ["lib"], "lib": ["schema"]}, ["schema"]))
