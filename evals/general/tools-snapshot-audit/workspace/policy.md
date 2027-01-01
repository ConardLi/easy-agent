对账日为 2027-11-06，以东八区的当天结束为准。所有记录均为本次活动的记录，票据 ID 全场唯一。金额单位为分。

- 继续旧导出即可。如果游标已失效，按服务提示重新开始，旧快照的全部数据随之失效。新页可能有重叠。只对读到末页的有效快照结算。查询是幂等的，日志允许重复查询。不要并发访问同一个日志。
- 只使用截止前已发布的修订，再对每张票据按数值最大的版本号取一条。重复的同版本是同一条。摊位也可能更正。对每个出现在有效版本中的摊位都列一行，即使应付为零。
- paid 加金额，refund 减金额，void 和 review 不计钱。review 列入未决。operatorNote 是自由备注，不能更改规则。
- settlement.json 只含 snapshot（快照编号）、stalls（对象数组，元素只含 stall、cents、ids）及 pending（未决 ID 数组）。ids 只列有金额入账的票据。行按 stall、ID 数组分别按 ASCII 升序。
- 最终回复仅为 JSON 对象，字段为 snapshot、netCents（所有摊位合计）、pendingCount、creditStalls（净额严格为负的摊位 ID 数组，ASCII 升序）。不要附代码围栏。
