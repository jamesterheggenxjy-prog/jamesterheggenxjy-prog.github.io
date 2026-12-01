---
title: 缓存一致性：两个核怎样读到最新值
description: 沿一条缓存行追踪 MESI 的读写、失效确认和脏数据交接，再看一致性目录如何处理同时到达的请求。
date: '2026-11-25'
tags: [微架构安全, 高速缓存, 缓存一致性, MESI]
book: microarch-00-intro
---

[上一篇的写回例题](./microarch-01e-cache-stores.md#store-trace)中，核 0 把地址 `0x1020` 的整数从 5 改成 9。新值留在 L1，下一级可以暂时保留 5。现在增加一个核 1，先让两个 L1 都读到 5，再由核 0 写入 9。核 0 什么时候能写？核 1 之后的读应当到哪里找数据？这两个问题把缓存一致性的权限和数据路径连了起来。

以下追踪一条 64 字节的物理行 A，起点为 `0x1000`，被修改的字在行内偏移 `0x20`。两核各有私有 L1，片上共享 L2 保存目录信息。先用便于手算的 MESI 模型讲完主例，再对照 gem5 v24.1.0.3 的 Ruby `MESI_Two_Level`。文中的交接顺序属于例题题设。

首次阅读可以先把访存地址当作已经翻译好的物理地址。主例依次解决谁能写、谁持有最新数据、请求同时到达时怎样交接。读到原子指令与跨地址排序时，问题换成多笔访存在什么条件下对程序可见。最后的设备例题再加入缓存之外的参与者，沿用前面判断最新副本位置的方法。需要从程序地址推到物理行时，再查[地址翻译](./microarch-02a-translation.md#sv39-walk)。

[[toc]]

## 为什么多个核心需要缓存一致性 {#coherence-problem}

先只看一个内存字。初始值为 5，核 0 和核 1 都读过它，因此两个私有 L1 中各有一份 5。核 0 把这个字写成 9 后，核 1 若仍直接使用自己的副本，就会读回旧值 5。问题不是主存有没有及时更新，而是处理器必须确保每次读都能找到当前应当使用的版本。

一致性协议为每条缓存行安排读写权限，并在权限变化时通知可能持有副本的核心。核 0 获得独占写权以前，核 1 的副本必须失效，或者由协议把更新传播给它。写权限到手以后，核 0 才能让新值 9 成为该行新的有效版本。下一次核 1 读这条行时，一致性系统必须让它得到 9，而不能继续从旧副本取 5。

协议按**物理缓存行**工作。在本例中，`0x1020` 和 `0x1008` 去掉低 6 位后，行基址都是 `0x1000`。两个核即使各自写不同的 4 字节整数，也都要取得 A 的写权。这正是[伪共享](./microarch-01g-false-sharing.md#sharing-layout)发生的条件之一。

本课采用写失效协议，可以用两条规则检查每一次交接。第一，写权限只能交给一个核，其他核持有的可读副本须先失效。第二，交接必须保存上一轮写入结束时的数据。只有第一条仍会出错。假如核 0 写完 9 并交还写权，目录却从保存着 5 的 L2 直接给核 1 回包，系统虽一直只有一个写者，核 1 仍会得到错误的值。此时应从目录记录的核 0 取得最新数据。下一级可以暂时保留旧值，因为它的状态会阻止控制器直接用这份旧数据应答。

对同一地址，缓存一致性协议还要为写入建立所有核心都能接受的先后顺序。它不负责规定不同地址之间所有加载、存储应以什么顺序对软件可见；跨地址的顺序属于处理器内存模型和程序同步的范围。本文末尾会用一个发布数据的例子区分这两件事。

## 谁来找到其他副本：广播与目录 {#coherence-organizations}

一致性协议必须知道失效消息应送到哪里。较小的多核系统可以采用**侦听式协议**：核心把 `GetM` 或 `Invalidate` 请求广播到共享总线上，每个缓存控制器都检查本地标签，持有目标行的控制器按协议降级或失效并回应。广播使每个缓存都能观察到同一请求顺序，结构直接；核心和请求增多后，总线广播会占用更多带宽，也限制可扩展性。

**目录式协议**为每条行保存“可能的共享者”以及当前所有者等信息。物理行地址决定请求发到哪个目录控制器。以四核、完整位向量为例，约定第 0 位代表核 0，`0101₂` 就表示核 0 和核 2 可能有副本。核 0 请求写权限时，控制器从集合中去掉请求者，剩下 `0100₂`，所以只需向核 2 发失效。若该行已有独占持有者，目录还可以把取数请求转发给它。完整位向量的每条记录随核数增大，占用的元数据也随之增长。下面追踪的 Ruby 实现用 `Sharers` 和 `Exclusive` 分别表示这两种信息。

图 1 中的 Ruby `MESI_Two_Level` 是目录式组织的一个可查实现。两个 L1 分别保存数据与稳定/过渡状态；负责 A 的 L2 行表项保存数据和目录字段；片上互连传送请求、数据、失效及确认。状态机控制器根据收到的消息和当前状态选择转移。事务缓冲项（TBE）则暂存尚未完成的交接，例如请求者、待交付数据和还差多少确认。缓存数据、目录信息、控制状态和网络消息是四种不同对象，读代码时不应把它们都叫作“缓存状态”。

## 谁保存数据，谁知道该找哪个核 {#mesi-structure}

图 1 是 gem5 Bootcamp 的 Ruby 控制器组织示意。上层的 L1 控制器分别接各核心，中间的片上互连传输请求、数据和确认消息，下层的 L2 与目录控制器为请求选择数据路径。图概括 Ruby 可连接的控制器类型。本例只使用其中两个 L1 和负责行 A 的 L2。选定的 `MESI_Two_Level` 把片上的共享者和独占持有者信息放在 L2 行表项中。图上的 `Directory controller` 还承担到主存一侧的接口，请求行 A 时先看负责它的 L2。

<figure class="lesson-figure">
<a href="/microarch/gem5-ruby-controllers.svg"><img src="/microarch/gem5-ruby-controllers.svg" alt="gem5 Ruby 官方框图，多个核心和 L1 控制器通过片上互连与 L2 控制器、目录控制器相连" width="820" height="399" loading="lazy" decoding="async"></a>
<figcaption>图 1　Ruby 控制器与片上互连。对本例追踪两个 L1 和管理行 A 的 L2 即可。点击查看大图。</figcaption>
</figure>

一条行会涉及三处状态。L1 的标记、数据和 MESI 状态决定核心是否能本地读写。L2 行表项包含数据和目录元数据，决定共享者可能在哪些 L1，以及当前的独占持有者是谁。另有在途记录保存一次未完成交接所需的请求者、数据和剩余确认等信息。等确认的计数与缓存行的数据分开保存，写权才能与消息的实际到达顺序相符。

<div role="region" aria-label="缓存一致性控制器使用的字段" style="max-width:100%; overflow-x:auto">

| 要查的字段 | Ruby 对照 | 本例用它回答什么 |
| --- | --- | --- |
| 本地数据和权限 | L1 的 `DataBlk`、`CacheState` | 核 0 的 L1 有 5，还要申请写权吗 |
| 共享者集合 | L2 的 `Sharers` | 核 0 写前，哪里可能还有只读副本 |
| 独占持有者 | L2 的 `Exclusive` | L2 数据可能过期时，读请求要转给谁 |
| 有待处理的确认 | L1 过渡表项 TBE 的 `pendingAcks` | 核 0 的升级还缺什么，何时能完成 |

</div>

## 有一份副本，未必已经能写 {#mesi-states}

MESI 的四个字母表示私有缓存行在事务收尾后的稳定状态。读权限、写权限和下一级是否已经持有最新数据，可以从状态一起判断。

<div role="region" aria-label="MESI 稳定状态和读写权限" style="max-width:100%; overflow-x:auto">

| 状态 | 本地能做什么 | 其他副本与下一级 |
| --- | --- | --- |
| I，Invalid | 不能用本地这行完成读写 | 要向一致性系统取得副本或权限 |
| S，Shared | 可读，写之前要升级 | 其他 L1 可能也有可读副本 |
| E，Exclusive | 可读，能在本地写并转成 M | 本 L1 独占，数据还未被改过 |
| M，Modified | 可读写 | 本 L1 独占，且负责在需要时提供最新数据 |

</div>

例如核 0 已经有 S 行，写 `0x1020` 时标记会匹配，偏移也正确，但还缺一致性写权。它已经持有行中的其余字节，可以申请升级而无需重取整行。若处于 I，局部写入通常既要申请写权，也要取得未被该笔存储覆盖的字节。[写分配一节](./microarch-01e-cache-stores.md#store-allocation)给出了同一地址的字节例子。

写入的过程遵循一个基本约束。同一条行可以有多个读者，获得独占写权之后，只保留一个可写的私有副本。其他核之前持有的只读副本必须被撤销，否则后续读取还会从旧数据命中。

## 从两个 5 到两个 9 {#mesi-trace}

题设给定操作次序，各次操作按表中的顺序完成。L2 开始已有 A 的数据，两个 L1 都处于 I。表中只把偏移 `0x20` 的字写出来，协议处理的仍是完整缓存行。

<div role="region" aria-label="两个核依次读写缓存行 A" style="max-width:100%; overflow-x:auto">

| 操作完成时 | 核 0 的 L1 | 核 1 的 L1 | L2 对 A 保存的值与目录 |
| --- | --- | --- | --- |
| 核 0 读 A | E，5 | I | 5，核 0 独占 |
| 核 1 读 A | S，5 | S，5 | 5，两个核可读 |
| 核 0 写入 9 | M，9 | I | 数据仍是 5，核 0 独占 |
| 核 1 再读 A | S，9 | S，9 | 更新为 9，两个核可读 |
| 核 1 写入 12 | I | M，12 | 数据仍是 9，核 1 独占 |

</div>

第一次只有核 0 读，L2 可以授予 E。这样如果核 0 立即写，便可直接转 M。主例的第二步先让核 1 读，核 0 降为 S。此后核 0 的第一次写要经过升级。

### 失效请求发出了，还要等什么 {#mesi-upgrade}

将第三行拆开。下表里的“剩余确认”表示核 0 尚需得到多少来自其他副本的确认，记法是教学抽象。

<div role="region" aria-label="写权限升级时的失效和确认顺序" style="max-width:100%; overflow-x:auto">

| 事件 | 核 1 的副本 | 核 0 的写入 | 剩余确认 |
| --- | --- | --- | ---: |
| 核 0 申请升级，目录找出核 1 | 仍可读 5 | 等待 | 1 |
| 核 1 收到失效，清除本地可用状态，回送确认 | I | 确认在路上，仍等待 | 1 |
| 核 0 收到最后一个确认，完成升级 | I | 写出 9，进入 M | 0 |

</div>

已发出失效消息，意味着核 1 将来会处理它。在消息真正到达核 1 之前，核 1 仍可能从本地读 5。核 0 等到确认，才知道旧副本已经撤销。两者都成立，就能让旧的 5 和新的 9 对应到不同的访问时段。

gem5 Ruby 中，L1 将 S 状态的存储转入 `SM`，发送 `UPGRADE`。L2 在 `SS` 接到该请求后向其他潜在共享者发失效，同时把需要的确认信息告知请求者，过渡到 `SS_MB`。请求者凑齐所需确认后可以完成写，并用独占 `UNBLOCK` 让 L2 结束这一轮。这也解释了为什么只读四个稳定状态会漏掉一段等待。真实实现的确认可能经不同消息到达，计数记法也比上表更细。

### 失效确认比目录回复先到怎么办 {#mesi-ack-arrival}

上表把应收确认数视为已知。实际升级时，核 0 的 L1 发出 `UPGRADE`，负责行 A 的 L2 才根据 `Sharers` 确定有几份副本要撤销。L2 发给核 0 的回复携带这个数量。各共享者收到 `INV` 后，则直接向核 0 回送失效确认。消息来自不同控制器，先到的可以是目录回复，也可以是另一个 L1 的确认。

在 gem5 Ruby 的这个协议中，核 0 的事务缓冲项 `pendingAcks` 初始为 0，每次从中减去消息的 `AckCount`。L2 把预期数量写成负数，其他 L1 的每条失效确认携带 `+1`。仍用两核主例。只有核 1 需要失效，所以 L2 的回复携带 `−1`。

<div role="region" tabindex="0" aria-label="两种消息到达顺序下的确认计数" style="max-width:100%; overflow-x:auto">

| 到达顺序 | 处理第一条消息后 | 第二条消息到来时的检查 |
| --- | --- | --- |
| L2 回复 → 核 1 的确认 | `0 − (−1) = 1`，还差一份确认 | `1 − 1 = 0`，进入 M，完成写入并发独占解除阻塞消息 |
| 核 1 的确认 → L2 回复 | `0 − 1 = −1`，先记下已经收到的一份确认 | `−1 − (−1) = 0`，执行相同的状态转移 |

</div>

负值记录的是已经收到、但还没有与目录给出的预期数量抵消的确认。L1 在处理这类消息时检查相减的结果，落到 0 就触发 `Ack_all`。申请刚发出时的初值虽也是 0，仍处在等待升级的 `SM` 状态，尚未发生这个事件。L2 同时在 `SS_MB` 等核 0 的独占解除阻塞消息。如果核 1 的副本已经失效、重新发出的 `GETS` 此时抵达 L2，L2 会让它等待。等升级收尾，目录才能按新的所有者继续处理这笔读。

::: details 练习｜再多一个共享者

令核 1、核 2 都持有旧副本。核 1 的确认先到，随后到达 L2 回复，最后才收到核 2 的确认。逐步算出何时能完成写入。

第一条把计数从 0 减到 `−1`。L2 回复携带 `−2`，相减得到 1，此时还差核 2。最后得到 `1 − 1 = 0`，这笔升级才完成。
:::

### 下一级仍是 5，第二个核怎样读到 9 {#mesi-owner}

核 1 已经没有有效副本，再读会发出 `GETS`，即申请可共享副本。L2 看到行 A 的独占持有者是核 0。在 Ruby `MESI_Two_Level` 的 `MT` 状态中，L2 不能把自己的数据直接当成最新值。它将请求转发给核 0，核 0 把 9 所在的完整数据送到请求者，并把最新数据交给 L2，自己的 L1 降为 S。

这次交接在 L2 所需的两个事件可以先后到达。收到所有者的数据，L2 才能把 5 换成 9。收到请求者的 `UNBLOCK`，它确认请求者已经拿到所需权限。Ruby 用 `MT_IIB` 表示两件事都在等，用 `MT_IB` 和 `MT_SB` 区分只剩哪一件。两件都到齐后回到 `SS`。片上 L2 更新成 9，主存什么时候也有 9，还要看 L2 的写回策略。

把核 1 收到数据的时刻固定为第 20 周期，比较发往 L2 的两条消息在网络中以不同顺序到达。第 23 周期，第三个核也对 A 发来 `GETS`。下表只跟踪 L2 已处理的消息和它自己的副本。

| 到达 L2 的顺序 | 第 22 周期后的状态 | 此时 L2 数据 | 第 23 周期的新请求 | 第 26 周期后 |
| --- | --- | ---: | --- | --- |
| 第 22 周期 `UNBLOCK`，第 26 周期所有者数据 | `MT_IB`，已记入核 1 | 5 | 暂停 | 写入 9，进入 `SS`，唤醒等待者 |
| 第 22 周期所有者数据，第 26 周期 `UNBLOCK` | `MT_SB`，仍待记录核 1 | 9 | 暂停 | 记入核 1，进入 `SS`，唤醒等待者 |

第一行中，核 1 已从核 0 收到 9，但 L2 还没收到自己的那份数据。第二行中，L2 已有新数据，但尚未确认整次共享交接。此版本把两种过渡状态下的新请求都按行暂停。第 26 周期唤醒后，第三个核的读请求才有机会按 `SS` 路径处理，由 L2 提供 9。实际响应还要经过队列和互连。

目录中的共享者记录可以是“可能仍持有”的集合。Ruby 允许私有 L1 的某些干净行静默逐出，因此目录里出现一个核，通常表示需要按协议处理它，不能反过来断言它下一次本地访问一定命中。

### 目录记着共享者，它却已经换出了这条行 {#mesi-stale-sharer}

设一个四核目录的共享者位向量为 `0101`，核 0 与核 2 都曾读过 A。现在核 2 的私有缓存把 A 作为干净行换出，并按题设静默完成，没有立刻修改目录。目录仍记录 `0101`，实际持有 A 的只有核 0。

接下来核 0 要写 A。目录按记录把请求者自身排除，向核 2 发送失效消息。核 2 查找后发现 A 已经不在本地，仍按本题协议回应确认。核 0 收到所需确认后，才完成写权限交接。多发送一次消息会增加开销，但目录没有漏掉可能持有副本的核。

| 阶段 | 目录记录 | 核 0 的 A | 核 2 的 A |
| --- | --- | --- | --- |
| 两核读完 | `0101` | S | S |
| 核 2 静默换出 | `0101` | S | I |
| 核 2 回复失效确认 | 仍按本轮事务处理 | 等待升级完成 | I |
| 升级完成 | 核 0 为独占持有者 | M | I |

这个四核时序是教学模型，具体消息和目录字段以协议实现为准。要理解目录记录为何允许比实际持有者更宽，可以比较相反情况。若核 2 实际仍有可读副本，目录却漏记了它，核 0 就可能在没有撤销该副本的情况下获得写权。目录协议必须防止这种遗漏，并处理在途请求造成的状态变化。

::: details 练习｜增加一个实际持有者

把题设改成核 0、核 1、核 2 都实际持有 A，目录记为 `0111`。核 0 请求写权限时，目录需要向哪些核处理失效？

排除请求者核 0 后，剩下 `0110`。核 1 和核 2 都是需要处理的对象。二者的确认到齐后，才可按本题规则完成升级。
:::

### 写缺失与两个写请求的先后 {#mesi-write-miss}

换一个请求顺序。核 0 和核 1 都持有 A 的 S 副本，核 2 尚未读过这条行。A 的 `0x1020` 仍是 5，行内另一个字 `0x1008` 是 3。核 0 先申请把 `0x1020` 写成 9，核 2 随后要把 `0x1008` 写成 7。假定负责 A 的 L2 先受理核 0 的请求，且核 2 的请求在第一轮失效尚未完成时到达。

<div role="region" aria-label="两个并发写请求的目录状态" style="max-width:100%; overflow-x:auto">

| L2 看到的事件 | 负责 A 的状态 | 数据和写权限怎样交接 |
| --- | --- | --- |
| 核 0 请求 `UPGRADE` | `SS → SS_MB` | 向核 1 发失效。核 0 已有整行，只申请写权限 |
| 核 2 请求 `GETX` | 仍为 `SS_MB` | 核 2 缺少整行，申请数据和写权限。L2 暂停这条请求 |
| 核 0 收齐确认并回送独占 `UNBLOCK` | `SS_MB → MT` | 核 0 已完成这次写入，L2 把核 0 记为独占持有者，再唤醒等候的请求 |
| L2 继续处理核 2 的 `GETX` | `MT → MT_MB` | L2 转发给核 0。核 0 交出包含新值 9 的整行，并撤销自己的副本 |
| 核 2 取得独占副本并回送独占 `UNBLOCK` | `MT_MB → MT` | 核 2 写入 7，成为新的独占持有者 |

</div>

最后，核 2 持有的行中，`0x1008` 为 7，`0x1020` 为 9。核 2 虽然只写 4 字节，仍需收到前一持有者交来的旧行，才能保留同一行中已经更新的其他字节。这也给出了区分 `UPGRADE` 和 `GETX` 的方法。前者在主例中只有权限缺失，后者缺少当前数据和权限。Ruby 在 `SS_MB` 中暂停的是**同一行**的其他请求。每条行的实际受理次序由运行时请求和控制器决定。

再把核 2 的目标也改成 `0x1020`，写入值仍为 7，并保持表中“核 0 写入完成后才将整行交给核 2”的题设顺序。核 0 先使该字从 5 变成 9，核 2 接收含 9 的整行后，再把同一个字改成 7。最终该字为 7，行内其他字节仍继承核 0 交出的版本。两个核获得写权限的先后，决定了这两次对同一位置写入在此例中的次序。

如果把题设改为核 2 先完成写入 7，随后核 0 再取得写权限并写入 9，最终该字便为 9。不能只根据两个请求由不同核心几乎同时发出，就断定哪一个值最终保留；还需要知道实际的权限交接以及写入完成次序。对于不同字的原例，则要确保第二位写者取得包含第一位写者修改的整行，才能同时保留 7 和 9。

### 脏行换出时，最新值交到哪里 {#mesi-dirty-eviction}

回到两核的主例。核 1 把 `0x1020` 写成 12 之后，核 1 的 L1 为 M，L2 数据仍是 9。如果核 1 现在需要把该行所在的路腾给另一条行，它必须把 12 所在的整行交出去。在所选 Ruby 实现中，L1 将换出的数据暂存在事务表项中，发送 `PUTX` 并等待写回确认。L2 收到当前持有者的 `PUTX` 后，把数据更新成 12，清除私有副本的记录并回复确认。若此后核 0 读 A 而数据仍在 L2，L2 就能直接给出 12。主存可在 L2 再次写回以前保留旧值。

也可以从共享层发起换出。在包含式组织中，共享层替换 A 时，还要处理私有缓存里的 A。若只剩干净副本，控制器可以发失效并等待确认；若有独占持有者，则还得判定是否要收回更新的数据。[共享缓存的替换例题](./microarch-06a-shared-cache.md#llc-back-invalidation)追踪了干净共享行的这条路径。

### MOESI 怎样处理多个核读取同一条脏行 {#moesi-owned}

回到主例中的行 A。核 0 把 `0x1020` 从 5 写成 9，随后核 1 来读。前面的 Ruby MESI 实现会在读共享时更新 L2。下面换成带 **O（Owned，拥有）**状态的目录协议，沿用《内存一致性与缓存一致性入门》第 8.4 节中的 MOSI 事务。MOSI 省去了本题用不到的 E 状态，便于单独观察 O 的作用。

在这个模型中，目录控制器对每条行保留所有者编号和共享者集合。私有缓存仍保存每条副本的状态与数据。O 表示某个私有缓存保管最新整行，并负责给后来者提供数据。这个缓存可以读该行，若要再写仍须申请 M。其他核可以同时持有 S 副本，读到的也都是 9。下一级存放的数据可以暂时停在 5，此时目录按所有者编号转发读请求。

| 按顺序完成的事务 | 核 0、核 1、核 2 的状态 | 目录中的所有者／其他共享者 | 下一级的 `0x1020` |
| --- | --- | --- | ---: |
| 核 0 已经写入 9 | M、I、I | 核 0／无 | 5 |
| 核 1 发 `GetS`，核 0 回送 9 | O、S、I | 核 0／核 1 | 5 |
| 核 2 发 `GetS`，核 0 再回送 9 | O、S、S | 核 0／核 1、核 2 | 5 |
| 核 1 发 `GetM`，完成权限交接后写入 12 | I、M、I | 核 1／无 | 5 |

最后一行开始前，核 1 已有整行最新数据，但只有读权限。在所选教学协议中，目录把 `GetM` 转给核 0，并向核 2 发失效。核 0 撤销自己的 O 副本，把整行和应等的确认数一起交给核 1。核 2 回一个失效确认。核 1 收妥数据与确认后进入 M，才把 9 改成 12。因而 O 允许了第二、三行的读共享，同时保留了最后一行写入前的独占条件。具体实现可以优化已经有数据的请求者如何取得写权。

::: details 练习｜拥有者先换出，核 1 还没申请写

停在第三行。现在先让核 0 换出 A，等该事务完成后再让核 1 申请写权。核 0 要交出什么？第二笔事务又找谁？

核 0 以 `PutO` 送出包含 9 的整行，下一级接收后更新到 9。核 1、核 2 仍保有 S 副本，目录取消原所有者并记录共享状态。接下来核 1 的 `GetM` 走目录的 S 路径，目录已有可提供的数据，只需让另一个共享者核 2 失效，不再向核 0 转发读数据的请求。相比之下，若先换出的是核 2 的 S 副本，核 0 仍是 O，下一级也可以继续保留 5。
:::

进一步考虑两笔写请求互相交错。仍从第三行开始。若核 0 发出 `GetM` 想从 O 升到 M，它在书中的 `OMAC` 过渡状态里已经有可用数据，只等目录给出的确认数和其他核的确认。如果核 1 的 `GetM` 先被目录处理，核 0 会先收到为核 1 转发的写请求。核 0 必须把行交出去，自己的升级也失去了原本可复用的副本。协议将它转入 `IMAD`：对核 0 而言，现在既要等数据，也要等失效确认。等它后续获得写权时，就能接到核 1 交出的最新版本。这个顺序由目录受理决定，即使核 0 更早从本地发出请求，结果也可能如此。

## 用 C 程序复算失效确认前后的值 {#mesi-model}

下面的 C 程序只保存行 A 中正在分析的 4 字节整数，以及两个 L1 的稳定状态。L2 保存共享层当前记录的值；升级结构保存请求者、新值和还未确认的失效对象。函数调用由主程序显式排列，所以读者可以在失效消息到达、确认尚未返回的中间状态停下来检查。程序没有模拟总线时序或真实处理器，只复算本节给定的协议状态转移。

把代码保存为 `mesi_line.c`，用 `gcc -std=c11 -O2 -Wall -Wextra mesi_line.c -o mesi_line` 编译，再运行 `./mesi_line`。

~~~c
#include <assert.h>
#include <stdbool.h>
#include <stdio.h>

enum { CORE_COUNT = 2 };

typedef struct {
    char state;
    bool valid;
    int value;
} CacheCopy;

typedef struct {
    bool active;
    unsigned requestor;
    int new_value;
    bool waiting_ack[CORE_COUNT];
} Upgrade;

typedef struct {
    int l2_value;
    CacheCopy l1[CORE_COUNT];
    Upgrade upgrade;
} CoherentLine;

static bool read_line(CoherentLine *line, unsigned core, int *value)
{
    CacheCopy *local = &line->l1[core];
    CacheCopy *peer = &line->l1[1u - core];

    if (local->valid) {
        *value = local->value;
        return true;
    }
    if (line->upgrade.active)
        return false;

    if (peer->valid && (peer->state == 'E' || peer->state == 'M')) {
        line->l2_value = peer->value;
        peer->state = 'S';
    }

    *local = (CacheCopy){
        .state = peer->valid ? 'S' : 'E',
        .valid = true,
        .value = line->l2_value
    };
    *value = local->value;
    return true;
}

static void start_store(CoherentLine *line, unsigned core, int new_value)
{
    CacheCopy *local = &line->l1[core];
    CacheCopy *peer = &line->l1[1u - core];

    assert(!line->upgrade.active);
    assert(local->valid);

    if (local->state == 'S' && peer->valid && peer->state == 'S') {
        line->upgrade = (Upgrade){
            .active = true,
            .requestor = core,
            .new_value = new_value,
            .waiting_ack = {false, false}
        };
        line->upgrade.waiting_ack[1u - core] = true;
        return;
    }

    assert(local->state == 'E' || local->state == 'M');
    local->state = 'M';
    local->value = new_value;
}

static void deliver_invalidation(CoherentLine *line, unsigned core)
{
    assert(line->upgrade.active);
    assert(line->upgrade.waiting_ack[core]);

    line->l1[core] = (CacheCopy){.state = 'I', .valid = false, .value = 0};
}

static void deliver_ack(CoherentLine *line, unsigned core)
{
    Upgrade *upgrade = &line->upgrade;

    assert(upgrade->active);
    assert(upgrade->waiting_ack[core]);
    assert(!line->l1[core].valid);

    upgrade->waiting_ack[core] = false;
    if (!upgrade->waiting_ack[0] && !upgrade->waiting_ack[1]) {
        line->l1[upgrade->requestor] = (CacheCopy){
            .state = 'M',
            .valid = true,
            .value = upgrade->new_value
        };
        upgrade->active = false;
    }
}

static void print_copy(const CacheCopy *copy)
{
    if (copy->valid)
        printf("%c/%d", copy->state, copy->value);
    else
        printf("I/-");
}

static void show(const CoherentLine *line, const char *event)
{
    printf("%s  ", event);
    print_copy(&line->l1[0]);
    printf("  ");
    print_copy(&line->l1[1]);
    printf("  L2=%d  ACK=[", line->l2_value);

    bool first = true;
    for (unsigned core = 0; core < CORE_COUNT; ++core) {
        if (line->upgrade.active && line->upgrade.waiting_ack[core]) {
            printf("%s%u", first ? "" : ",", core);
            first = false;
        }
    }
    puts("]");
}

int main(void)
{
    CoherentLine line = {
        .l2_value = 5,
        .l1 = {
            {.state = 'I', .valid = false, .value = 0},
            {.state = 'I', .valid = false, .value = 0}
        }
    };
    int value;

    if (!read_line(&line, 0, &value) || value != 5)
        return 1;
    show(&line, "R0");
    if (!read_line(&line, 1, &value) || value != 5)
        return 1;
    show(&line, "R1");

    start_store(&line, 0, 9);
    show(&line, "UPGRADE");
    if (!read_line(&line, 1, &value) || value != 5)
        return 1;
    deliver_invalidation(&line, 1);
    show(&line, "INV");
    if (read_line(&line, 1, &value))
        return 1;
    deliver_ack(&line, 1);
    show(&line, "ACK");

    if (!read_line(&line, 1, &value) || value != 9)
        return 1;
    show(&line, "R1=9");

    start_store(&line, 1, 12);
    deliver_invalidation(&line, 0);
    deliver_ack(&line, 0);
    show(&line, "W1=12");
    return 0;
}
~~~

预期输出：

~~~text
R0  E/5  I/-  L2=5  ACK=[]
R1  S/5  S/5  L2=5  ACK=[]
UPGRADE  S/5  S/5  L2=5  ACK=[1]
INV  S/5  I/-  L2=5  ACK=[1]
ACK  M/9  I/-  L2=5  ACK=[]
R1=9  S/9  S/9  L2=9  ACK=[]
W1=12  I/-  M/12  L2=9  ACK=[]
~~~

`main` 在失效前检查核 1 仍能读 5，失效后再检查它的读需要等待。确认到达核 0 以后，核 0 才把 9 写入独占行。核 1 随后读缺失的行，从持有者取得 9。模型把这次数据交接、L2 更新和两边转为 S 放在一次 `read_line` 调用里。最后核 1 按同样的升级步骤获得写权，输出 `W1=12`，与主例最后一行相符。

程序把消息交付顺序写在 `main` 里。它用 `false` 表示读缺失遇到在途升级，由调用方在确认后重试。增加第三个核的写缺失时，还需要为该核保存待处理的 `GETX`，等本轮交接完成后再取回整行。上面 L2 的 `SS_MB` 和 `MT_MB` 展示了 Ruby 如何记录这些等待。

::: details 练习｜核 1 从来没读过 5
从 `main` 的初始状态出发，核 0 先用 `read_line(&line, 0, &value)` 取得 5。跳过核 1 的初次读取，直接调用 `start_store(&line, 0, 9)`。有没有失效确认要等？核 1 此时来读会得到几？

核 0 先取得 E。它可以直接写并转为 M，`upgrade` 仍为空。后来核 1 读时，还是要从独占持有者取出 9。E 转 M 可以在本地完成。
:::

## 两个核心怎样原子地增加同一个计数器 {#coherence-lrsc}

两个核心各执行一次计数器加一。假设计数器起初是 10，两个核心都在任何写入发生前读到 10，各自在寄存器里算出 11，随后依次写回 11。两次写入完全可以遵守缓存一致性，最终却只增加了 1。原子读改写需要让写入和它所依据的那次读取成为一个整体。RISC-V 的 Zalrsc 扩展用一对指令完成这种检查：先用 `LR` 读取并建立保留，再用 `SC` 尝试写入。

### 保留记录存什么

以普通可缓存内存中一个四字节对齐的计数器为例。每个 hart（硬件线程）有自己的保留状态。用一个简化硬件结构表示，可以把它看成一份包含地址范围和有效位的记录。执行 `lr.w` 时，读取的数据送进目标寄存器，同时登记一个覆盖这四个字节的**保留集合**。数据用于接下来的计算，保留集合用于判断这一轮计算还能否写回。两个 hart 可以同时读到同一个值，也可以同时保留同一个地址。

观察到其他 hart 对保留集合内的写入后，后续 `sc.w` 必须失败。实现可以用一致性事务提供这类冲突信息，ISA 规定的是最终可观察的结果。缓存行的 M、E、S、I 状态描述该行的缓存副本与访问权限。保留状态还关联某个 hart 上一次 LR，属于另一份状态。比如一个 hart 在 LR 后收到影响它的写入事件，后来即使重新获得该行的写入权限，也不能靠这份权限恢复原来的保留。

`sc.w` 使用三个寄存器：地址寄存器指出写到哪里，源寄存器给出要写的四字节值，目标寄存器接收状态。正常完成时，成功返回 0 并写入内存，失败返回非零且不更新内存。一次 SC 无论成功还是失败都会清掉本 hart 的保留，下次尝试要重新 LR。

### 看一轮失败和重试

下面是两个 hart 都执行的 RV64 指令序列。进入时 `a0` 指向同一个计数器。LR 把读出的 32 位值符号扩展到寄存器，SC 只取待写值的低 32 位。

```asm
retry:
    lr.w  t0, (a0)       # 读计数器，建立保留
    addi  t1, t0, 1      # 在寄存器中计算新值
    sc.w  t2, t1, (a0)   # 尝试写入，t2 接收状态
    bnez  t2, retry      # 写入失败，重新读并重新计算
```

| 顺序 | hart 0 | hart 1 | 计数器 |
| --- | --- | --- | --- |
| 1 | LR 读到 10，建立保留，算出 11 | | 10 |
| 2 | | LR 读到 10，建立保留，算出 11 | 10 |
| 3 | 这次写入使旧保留失效 | SC 写入 11，返回 0 | 11 |
| 4 | SC 返回非零，寄存器中的 11 没有写入内存 | | 11 |
| 5 | 重试时 LR 读到 11，算出 12；SC 写入 12，返回 0 | | 12 |

第 4 步的失败由写入事件触发。即使 hart 1 写回的数值碰巧等于写入前的值，仍不能把保留看成一次数值相等测试。第 5 步必须重算，直接用旧寄存器里的 11 再写一次仍会漏掉一次更新。表中的最后一次 SC 取教学例里允许的成功结果。实现允许某些尝试失败，重试代码必须处理非零状态。Zalrsc 对满足约束的重试循环和支持相应保证的内存区域规定了进展条件，竞争中没有每个 hart 固定的重试次数上限。

这段循环只更新计数器本身，未设置 `.aq` 和 `.rl`。如果程序还借计数器发布另一处内存中的数据，需要另行建立读写双方的内存顺序。后文的[就绪标志例题](#coherence-release-acquire)会推导这种跨地址的关系。

### 用 C 对照每一步

下面的模型由 `main` 按表格顺序交付读写事件。这里只有一个计数器，因此每个 hart 只需要一个有效位。成功写入使两个保留位都清零。模型将成功的检查和写入放在同一个步骤内，也省略了允许的其他失败原因。

```c
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

struct Counter {
    uint32_t value;
    bool reserved[2];
};

static uint32_t load_reserved(struct Counter *counter, unsigned hart)
{
    counter->reserved[hart] = true;
    return counter->value;
}

static int store_conditional(struct Counter *counter, unsigned hart,
                             uint32_t value)
{
    bool valid = counter->reserved[hart];
    counter->reserved[hart] = false;
    if (!valid)
        return 1;

    counter->value = value;
    counter->reserved[0] = false;
    counter->reserved[1] = false;
    return 0;
}

int main(void)
{
    struct Counter counter = { .value = 10, .reserved = { false, false } };
    uint32_t old0 = load_reserved(&counter, 0);
    uint32_t old1 = load_reserved(&counter, 1);
    int status1 = store_conditional(&counter, 1, old1 + 1u);
    int status0 = store_conditional(&counter, 0, old0 + 1u);
    printf("hart 1 SC=%d, hart 0 SC=%d, counter=%u\n",
           status1, status0, (unsigned)counter.value);

    old0 = load_reserved(&counter, 0);
    status0 = store_conditional(&counter, 0, old0 + 1u);
    printf("hart 0 retry SC=%d, counter=%u\n",
           status0, (unsigned)counter.value);
    return 0;
}
```

```text
hart 1 SC=0, hart 0 SC=1, counter=11
hart 0 retry SC=0, counter=12
```

::: details 练习｜另一个 hart 只更新同一行中的相邻字
计数器占 `0x1000–0x1003`，旁边的状态字段占 `0x1004–0x1007`，两者同在一条 64 字节缓存行。hart 0 对计数器执行 LR，hart 1 在 LR 和 SC 之间写状态字段。分别假定保留集合覆盖整行、只覆盖计数器的四个字节。能否推出 hart 0 的 SC 必然失败？

覆盖整行时，观察到的写入与保留集合重叠，SC 必须失败。只覆盖四字节时，这次写入没有命中保留集合，仅凭该写入和同一缓存行这两个条件，无法推出 SC 必须失败，也无法保证成功。先确定处理器的保留范围，再用访问地址判断冲突。
:::

### 一条 AMOADD 怎样读出旧值并写入新值 {#coherence-amoadd}

如果要做的运算已经由指令提供，可以让硬件在一次原子操作中完成读、加和写。还是两个 hart 对同一个计数器各加一，初值为 10。两边都执行下面的 RV64 指令，`a0` 指向四字节对齐的计数器。

```asm
    li        t1, 1
    amoadd.w  t0, t1, (a0)
```

`a0` 提供地址，`t1` 的低 32 位提供增量。指令在该地址读出旧字，把它与增量相加，低 32 位写回原地址。返回给 `t0` 的是**旧值**，在 RV64 上按 32 位符号扩展。把目的寄存器改成 `zero` 可以丢弃旧值，计数器仍会更新。正常完成的 `amoadd.w` 无需像上节那样由程序检查状态并重试。

### 谁取得写权限，谁执行加法

gem5 v24.1.0.3 的经典缓存支持一条可供查阅的数据路径。下图从 RISC-V 指令译码开始，画到请求由缓存行满足时的数据更新。

![gem5 经典缓存命中时，计数器地址和加法随请求传入缓存，旧字放入返回包，新字写入缓存行](/microarch/gem5-cache-amo.svg)

译码器为 `amoadd.w` 生成带加法操作的请求。请求中附带地址、宽度和加法操作对象。这个对象保存了增量，缓存可以在找到对应数据后对它调用。经典缓存处理 `SwapReq` 时要具备对该行的可写权限，缺少权限要先向下游取得。进入满足请求的路径后，它用块内偏移定位四字节计数器，先把旧数据复制进返回包，再调用加法对象修改行里的数据。因此，返回包里是更新前的字，行中已保存更新后的字。这个例子中的加法发生在满足请求的一端。其他实现可以把运算放在不同位置，ISA 只约束程序可观察到的原子结果。

假定 hart 0 先完成，缓存行里原先是 10。hart 0 的返回包先取走 10，所在行更新成 11。hart 1 之后取得写权限，凭一致性协议取得该行的新数据。它从 11 开始运算，返回 11，写入 12。如果 hart 1 先完成，两个返回值的归属互换。两个 hart 同时发起请求也不能各从旧值 10 独立完成更新。

| 先完成的 hart | hart 0 的 `t0` | hart 1 的 `t0` | 最终计数器 |
| --- | ---: | ---: | ---: |
| 0 | 10 | 11 | 12 |
| 1 | 11 | 10 | 12 |

### 在 C 中使用返回的旧值

C11 的 `atomic_fetch_add_explicit` 同样返回修改前的值。可以用该值为工作项分配编号。下面在一个线程里依次执行两次，便于核对返回值。实际并发调用时，先完成的一方取得 10，随后的一方取得 11。C11 规定操作语义，使用哪条机器指令由编译器和目标平台决定。

```c
#include <stdatomic.h>
#include <stdio.h>

int main(void)
{
    atomic_uint next = 10;
    unsigned first = atomic_fetch_add_explicit(&next, 1u, memory_order_relaxed);
    unsigned second = atomic_fetch_add_explicit(&next, 1u, memory_order_relaxed);
    unsigned next_id = atomic_load_explicit(&next, memory_order_relaxed);
    printf("IDs: %u, %u; next: %u\n", first, second, next_id);
    return 0;
}
```

```text
IDs: 10, 11; next: 12
```

这里的 `memory_order_relaxed` 仍保证对 `next` 的更新是原子的。编号可以交给各线程作为独立索引。若其他线程希望把计数器的变化当成“对应结果已经写好”的通知，还要建立对结果数据的可见顺序。后文[发布数据的例题](#coherence-release-acquire)就用一个具体的标志推导这个条件。

::: details 练习｜两个 hart 分别增加 2 和 3
初值仍为 10，hart 0 加 2，hart 1 加 3。最终值是多少？两边各可能取得哪个旧值？

最终值是 15。若 hart 0 先完成，hart 0 取到 10，hart 1 取到 12。若 hart 1 先完成，hart 1 取到 10，hart 0 取到 13。要从某一侧的旧值推出另一侧的结果，先确定谁更新了第一次，再按该侧的增量计算。
:::

## 发布数据时还需要什么顺序 {#coherence-vs-consistency}

缓存一致性主要回答“同一份数据的多个缓存副本怎样保持可解释”，并为同一地址上的写入确定一致的顺序。内存顺序则回答“程序对不同地址的读写，其他核心可以按什么顺序观察”。一个核心先写数据，再写就绪标志；另一个核心读到标志，并不只靠两条缓存行各自正确，就能推出它也一定读到新数据。还需要符合语言和 ISA 规定的同步关系。

### 两个地址都一致，为什么还会读到两个旧值 {#coherence-store-buffering}

先用一个存储缓冲（store buffer）例子把两种规则分开。令 `x`、`y` 初始都为 0，分别放在不同缓存行，两个 hart 执行以下代码。`sw` 和 `lw` 都访问自然对齐的 32 位普通内存。

```asm
# 约定 s0 = &x，s1 = &y；x、y 初值均为 0。
# Hart 0                         # Hart 1
li   t0, 1                       li   t0, 1
sw   t0, 0(s0)                   sw   t0, 0(s1)
lw   t1, 0(s1)                   lw   t1, 0(s0)
# 观察 t1：Hart 0 得到 r0，Hart 1 得到 r1。
```

一种可能的结果是 `r0 = 0`、`r1 = 0`。要沿每个 hart 自己的请求状态理解它：Hart 0 的存储先执行，地址、数据和有效状态进入本地的存储队列，但还没有对 Hart 1 可见；随后对 `y` 的加载与这笔 `x` 存储地址不同，不能从它转发，于是可以先从缓存层次读到旧值 0。Hart 1 同理，暂存对 `y` 的写入，同时从 `x` 读到 0。等两笔存储之后都取得一致性写权并传播，`x`、`y` 最终各自变成 1。

这个结果没有让同一个地址出现相互矛盾的版本。对 `x` 而言，Hart 1 在新存储对它可见以前读到 0，之后新值 1 才传播；`y` 也一样。每个地址都可以有一致的写入次序。问题出在程序把 `x` 和 `y` 两个地址上的事件合起来解释：源码先写再读，两个 hart 却都在对方写入可见以前完成了读取。RVWMO 允许这种 store-buffering 结果，因为普通写后接不同地址的普通读，并不自动形成跨地址的全局先后关系。

对照同地址的情况。若 Hart 0 改成先写 `x`、紧接着读 `x`，本 hart 的加载可以从仍在存储队列里的较新写入转发 1，不必等它先写入缓存；其他 hart 此时仍可能读到旧值。存储队列因此同时服务两种需求：尽早把已提交的写向一致性系统发送，以及让本 hart 后续的重叠加载取得正确的最新字节。转发说明本地加载拿到哪个值，并不表示这笔写已经对其他 hart 全局可见。BOOM 的队列字段和字节掩码见[加载怎样从存储队列拿到数据](./microarch-03d-load-store.md#lsu-entries)。

### 加了栅栏以后，怎样证明某个结果不能出现 {#coherence-fence-order}

把四条访存指令分别记作 `Wx`（Hart 0 写 `x`）、`Ry`（Hart 0 读 `y`）、`Wy`（Hart 1 写 `y`）、`Rx`（Hart 1 读 `x`）。推导时用 `A < B` 表示 A 在 RVWMO 的**全局内存顺序**中排在 B 前面。这个顺序用于检验观察到的结果。和流水线时钟相比，它回答的是另一件事：能否找到一个访存次序，同时满足指令的顺序约束和各条加载读到的值。

初始写入都已完成，本题每个地址只有另一 hart 写入一次 1。因此，`Ry` 读到 0 要求 `Ry < Wy`，否则此前最近一次写 `y` 的就是 `Wy`，返回值应为 1。同理，`Rx` 读到 0 要求 `Rx < Wx`。两条读都只读对方写的地址，本地存储转发在这里没有候选。

两个 hart 都在 `sw` 与 `lw` 之间加入 `fence rw, rw` 后，各自的存储必须排在自己的加载前。第一个 `rw` 选择栅栏前的普通内存读写，第二个 `rw` 选择栅栏后的普通内存读写。在本例里，所需的关系只有写在读之前，因此两处换成 `fence w, r` 也能排除同一结果。

| 约束来自哪里 | 全局顺序必须满足 |
| --- | --- |
| Hart 0 的栅栏 | `Wx < Ry` |
| `Ry` 读到初值 0 | `Ry < Wy` |
| Hart 1 的栅栏 | `Wy < Rx` |
| `Rx` 读到初值 0 | `Rx < Wx` |

合起来得到 `Wx < Ry < Wy < Rx < Wx`。任何一条访存都不能排在自身前面，所以两个读数不可能同时为 0。这项保证也不要求脏行写回 DRAM。在缓存一致性系统里，新值可以由持有该行的缓存按协议提供。

::: details 练习｜只给 Hart 0 加栅栏

保留 `Wx < Ry`，去掉 `Wy < Rx`。试着给四个操作排个顺序，让两次读仍返回 0。

一种可行顺序是 `Rx < Wx < Ry < Wy`。Hart 1 读 `x` 时，`Wx` 还未排到。Hart 0 读 `y` 时，`Wy` 也还未排到。两次都可读到初值，而 Hart 0 的顺序约束仍成立。

:::

### 用 C 枚举可能的全局顺序 {#coherence-fence-model}

下面的程序逐一检查四个操作的 24 种排列。初值都是 0，每个写操作将对应变量置为 1。读操作记录执行到该位置时的值。分别改变两侧是否有栅栏，比较能得到的读数。程序实现的是上面四条指令的顺序推导，运行结果与宿主机器是否采用 RVWMO 无关。

~~~c
#include <stdbool.h>
#include <stdio.h>

enum operation { WX, RY, WY, RX, OP_COUNT };

static void enumerate(unsigned used, int x, int y, int r0, int r1,
                      bool fence0, bool fence1, unsigned counts[2][2])
{
    if (used == (1u << OP_COUNT) - 1u) {
        ++counts[r0][r1];
        return;
    }

    for (int op = 0; op < OP_COUNT; ++op) {
        unsigned bit = 1u << op;
        if (used & bit)
            continue;
        if (op == RY && fence0 && !(used & (1u << WX)))
            continue;
        if (op == RX && fence1 && !(used & (1u << WY)))
            continue;

        enumerate(used | bit, op == WX ? 1 : x, op == WY ? 1 : y,
                  op == RY ? y : r0, op == RX ? x : r1,
                  fence0, fence1, counts);
    }
}

int main(void)
{
    puts("fence0 fence1 | (0,0) (0,1) (1,0) (1,1)");
    for (int f0 = 0; f0 <= 1; ++f0) {
        for (int f1 = 0; f1 <= 1; ++f1) {
            unsigned counts[2][2] = {0};
            enumerate(0, 0, 0, -1, -1, f0 != 0, f1 != 0, counts);
            printf("%6d %6d | %5u %5u %5u %5u\n", f0, f1,
                   counts[0][0], counts[0][1], counts[1][0], counts[1][1]);
        }
    }
}
~~~

保存为 `fence_order.c`，用 `gcc -std=c11 -O2 -Wall -Wextra fence_order.c -o fence_order` 编译。运行后会得到以下表格。

~~~text
fence0 fence1 | (0,0) (0,1) (1,0) (1,1)
     0      0 |     6     6     6     6
     0      1 |     1     3     3     5
     1      0 |     1     3     3     5
     1      1 |     0     1     1     4
~~~

`used` 的每一位标记一种已经放入顺序的操作。有栅栏时，枚举只在相应写操作已经放入后才考虑读操作。以练习中的顺序为例，先选 `Rx`，得到 `r1 = 0`。随后选 `Wx`，便可以选 `Ry`，得到 `r0 = 0`。最后选 `Wy`，把这一排列计入 `counts[0][0]`。如果给 Hart 1 也加了栅栏，第一步就不能选 `Rx`。表里的数字是符合题设的排列数，不能用来估计实机上每种结果的频率。

### 生产者写完数据以后怎样发布 {#coherence-release-acquire}

换回生产者和消费者的例子。C11 提供 release/acquire 原子操作，让消费者读到发布标志时，也能取得此前写入的数据。生产者先写 `payload`，再以 release 方式写 `ready`。消费者只有在 acquire 加载读到这次发布的 `ready = 1` 后才读取 `payload`。

~~~c
#include <assert.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>

static atomic_int payload = 0;
static atomic_int ready = 0;

static void *producer(void *unused)
{
    (void)unused;
    atomic_store_explicit(&payload, 42, memory_order_relaxed);
    atomic_store_explicit(&ready, 1, memory_order_release);
    return NULL;
}

static void *consumer(void *unused)
{
    (void)unused;
    while (atomic_load_explicit(&ready, memory_order_acquire) == 0) {
    }
    int value = atomic_load_explicit(&payload, memory_order_relaxed);
    assert(value == 42);
    printf("payload=%d\n", value);
    return NULL;
}

int main(void)
{
    pthread_t writer, reader;
    if (pthread_create(&writer, NULL, producer, NULL) != 0)
        return 1;
    if (pthread_create(&reader, NULL, consumer, NULL) != 0)
        return 1;
    if (pthread_join(writer, NULL) != 0)
        return 1;
    if (pthread_join(reader, NULL) != 0)
        return 1;
    return 0;
}
~~~

保存为 `release_acquire.c`，可用 `gcc -std=c11 -O2 -Wall -Wextra -pthread release_acquire.c -o release_acquire` 编译。程序退出等待后应输出 `payload=42`。这个结论可以沿四个操作逐项推导。

1. 写 `payload = 42` 在同一线程内先于发布 `ready = 1`。
2. 消费者退出循环的那次加载读取了 release 写入的 1。该 release 与读到它的 acquire 建立同步关系。循环中读到 0 的那些加载没有建立这条关系。
3. 消费者在退出循环后才读取 `payload`。把两段线程内的先后和中间的同步关系接起来，得到写 `payload = 42` **先行发生**（happens-before）于消费者读 `payload`。
4. 按 C11 对同一原子对象的写读一致性要求，消费者必须读到该次写入或修改顺序中更晚的写入。题设没有后续写入，因此只能读到 42。两处 `payload` 操作用 relaxed 已经足够，连接它们的顺序来自 `ready`。

若把 `ready` 的两处操作也改成 relaxed，变量仍然是原子的，但上面的第 2 步失去同步关系。C11 此时允许读到 `ready = 1` 后仍读到 `payload = 0`。即使真机反复输出 42，也只能说明本次编译和运行没有观察到另一种结果。

因此，分析多核执行时要先问是哪一种问题：一条缓存行的旧副本何时失效，是一致性问题；先写 payload、再发布 ready 的顺序如何约束，是内存模型和同步问题。把两者混称为“缓存同步”，会让人误以为一个核心观察到某条行的新值，就必然观察到此前所有其他行上的新值。

### 写入新指令以后，取指端什么时候能看到 {#coherence-fence-i}

前面一直讨论加载和存储。取指还有自己的路径：同一条缓存行的旧字节可能已经进了指令缓存，甚至被前端取出。数据侧读到新字节，只能证实那一次数据加载看到了修改。要让后续取指也使用新内容，需要处理架构规定的指令同步。

以实现了 Zifencei 的 RV64 为例。某段代码在地址 `0x2000` 处原来有 `addi a0, x0, 5`，指令字为 `0x00500513`，小端存放为 `13 05 50 00`。设运行时已经暂停所有可能执行这段代码的线程，在可写阶段把该指令改成 `addi a0, x0, 9`。指令字变成 `0x00900513`，字节为 `13 05 90 00`。两个版本都只给 `a0` 赋常数。这里用一个对齐的 32 位指令来比较同一地址上两种取指结果。实际运行之前仍须满足映射的执行权限。

| 事件 | 数据访问看到的内容 | 对取指能确定什么 |
| --- | --- | --- |
| 更新以前，hart 0 与 hart 1 都取过该指令 | 原指令字 `0x00500513` | 可能已经在各自的指令缓存或前端保存旧内容 |
| hart 0 完成写入，并通过数据读取核对字节 | 新指令字 `0x00900513` | 仅凭这次数据读取，不能判断任一取指端已经完成同步 |
| hart 0 执行 `FENCE.I`，之后在本 hart 重新取指 | 新指令字 | 本 hart 后续取指应看到此前已对本 hart 可见的修改，执行得到 9 |
| hart 1 尚未执行相应指令同步 | 即使它的数据加载已能读到新字节 | 仍不能依靠 hart 0 的 `FENCE.I` 保证 hart 1 的取指结果 |

规范给出的是取指可见性保证。若实现让数据与指令缓存彼此保持一致，`FENCE.I` 可能只需清理前端中已取到的旧指令。若指令缓存可以保留旧副本，还需要处理那份副本。两种做法都必须使栅栏后的取指满足同一个承诺。跨 hart 发布时，写入者先用数据栅栏使写入与通知建立规定的顺序，再让执行者完成各自的指令同步。只在写入者本地执行 `FENCE.I`，覆盖不了这两步。

Linux v6.12 的 RISC-V `riscv_flush_icache` 接口可以由内核处理线程迁移。对于请求同步整个地址空间内相关线程的调用，内核先同步本 hart，再用 SBI 或核间调用同步选中的远端 hart。没有立即通知的 hart，可以在下一次切入该地址空间时补做本地同步。此版本实际按地址空间安排同步，系统调用中的地址范围参数未被用来缩小它。

::: details 练习｜只有发布标志，执行端还没同步取指

假设 hart 0 写完新指令后发布一个就绪标志，hart 1 用前文的 acquire 读取确认写入已对自己可见。现在 hart 1 能否仅凭该标志推断执行结果为 9？

这一步保证的是数据层面的发布顺序。hart 1 仍要在看到新写入之后，完成一次本地指令同步，再进入这段代码。修改的是指令字时，要检查取指的同步。若还修改了页表中的执行权限或映射，则另外检查[地址翻译同步](./microarch-02a-translation.md#sv39-fence)。
:::

#### 没收到远端通知的核心，何时补做取指同步 {#coherence-icache-migration}

沿用 `0x2000` 的指令从 5 改成 9 的例子。用三个 hart 追踪 Linux v6.12 的核间调用路径。系统调用在 hart 0 上执行，目标是地址空间 A，远程同步采用 IPI（核间中断）。为了看清各个步骤，令 hart 1 一直运行 A，直到系统调用返回。hart 2 此时运行 B，且未被列入 A 的 CPU 掩码。也假定本例没有由别的上下文切换规则提前完成取指同步。

内核为 A 维护两份相关状态。`mm_cpumask(A)` 用来找需要立即发送通知的目标。它与地址空间切换和 TLB 管理有关，启用 ASID 时也可能保留曾运行 A 的 hart。因此这里直接给定它在发出通知时为 `{0, 1}`。`A->context.icache_stale_mask` 是另一份位图，切入 A 时用它判断是否要补做指令同步。它记录的是软件还会在哪里安排同步，可保守地保留标记。

| 事件 | A 的 `icache_stale_mask` | 实际完成同步的 hart |
| --- | --- | --- |
| `flush_icache_mm()` 开始 | `{0, 1, 2}` | 无，先为所有 hart 设置标记 |
| 调用者执行本地 `FENCE.I` | `{1, 2}` | hart 0 |
| 远程调用完成 | `{1, 2}` | hart 1 的 IPI 回调已执行本地 `FENCE.I` |
| hart 2 由 B 切入 A | `{1}` | hart 2 在切换路径检查并清位，再做本地同步 |
| hart 1 日后切出 A 再切回 | 空 | 还会因保留的标记补做一次同步 |

第三行中，v6.12 的 IPI 回调直接执行本地指令同步，未修改 A 的位图。系统调用成功返回后，hart 1 已经可以按新内容取指。保留标记意味着它将来切回 A 时可能再同步一次。hart 2 则从未获得该次远端通知。`switch_mm()` 先登记它已切入 A，再调用 `flush_icache_deferred()`。后者测试并清除对应位，执行保障数据可见顺序的内存屏障，再做本地取指同步。这样，即使 hart 2 以前取过旧指令，下一次进入 A 时也不能继续依赖旧内容。

下面的 C11 教学模型只模拟一次更新，用指令中的常数代表不同版本，假定数据写入已通过内核要求的顺序传给同步端。它省略实际取指、上下文寄存器和并发，通过输出对照立即通知和延迟同步的区别。

```c
#include <stdio.h>

struct AddressSpace {
    unsigned stale;
    unsigned instruction_memory;
    unsigned fetch[3];
};

static void synchronize(struct AddressSpace *mm, unsigned hart)
{
    mm->fetch[hart] = mm->instruction_memory;
}

static void enter_address_space(struct AddressSpace *mm, unsigned hart)
{
    unsigned bit = 1u << hart;
    if (mm->stale & bit) {
        mm->stale &= ~bit;
        synchronize(mm, hart);
    }
}

int main(void)
{
    struct AddressSpace a = { 0x7, 9, { 5, 5, 5 } };
    a.stale &= ~1u;
    synchronize(&a, 0);
    synchronize(&a, 1); /* 同步 IPI 回调不清 A 的位图 */
    printf("after IPI: hart 1=%u, stale=0x%x\n", a.fetch[1], a.stale);

    enter_address_space(&a, 2);
    printf("hart 2 entered: hart 2=%u, stale=0x%x\n", a.fetch[2], a.stale);
    enter_address_space(&a, 1);
    printf("hart 1 reentered: hart 1=%u, stale=0x%x\n", a.fetch[1], a.stale);
    return 0;
}
```

```text
after IPI: hart 1=9, stale=0x6
hart 2 entered: hart 2=9, stale=0x2
hart 1 reentered: hart 1=9, stale=0x0
```

::: details 练习｜发布时只有调用者在运行 A

把 A 的 CPU 掩码改成 `{0}`，让 hart 1 和 hart 2 都还在运行 B。其他条件不变，hart 2 日后迁入 A。需要发送 IPI 吗？hart 2 最终怎样取到 9？

这次没有远端 IPI 的目标。调用者做本地同步后，通过内存屏障把先前的写入和切入方的延迟同步建立顺序。hart 2 切入 A 时发现自己的待处理位，完成屏障和本地取指同步，随后取到新指令。它的位被清掉，而 hart 1 仍保留自己的标记。
:::

## 网卡收包后，CPU 何时能读到新数据 {#coherence-dma}

收包驱动往往要处理两块共享内存。一块是**接收描述符**，其中有缓冲区的 DMA 地址、完成状态和包长。另一块是**数据缓冲区**，网卡把收到的字节写在这里。下面选一种常见的安排：描述符用 `dma_alloc_coherent()` 分配，数据缓冲区用 `dma_map_single(..., DMA_FROM_DEVICE)` 建立流式映射并反复使用。CPU 观察描述符来判断设备是否交还缓冲区，再用 CPU 指针访问数据。描述符和缓冲区各有自己的地址、缓存属性和访问顺序。

### 同一物理行在两条访问路径上怎样变化

用一个非一致 DMA 平台的模型。数据缓冲区映射到物理页 `0x40567000`，第一条缓存行占 `0x40567000` 到 `0x4056703f`。假定驱动已经建立映射，缓冲区暂时归设备使用。上轮留下的首字节是 `0x11`，本轮网卡要把它改为 `0x42`。设备通过 I/O 端发写事务，CPU 从自己的数据缓存加载。为突出差别，假定设备在写完数据后才在一致的描述符上发布完成，而 CPU 缓存仍可能有一个干净的旧副本，例如设备持有缓冲区期间由推测读入。设备没有使这个副本失效。

| 时刻 | 一致描述符 | CPU 缓存中该行 | 设备可见的内存中首字节 |
| --- | --- | --- | --- |
| 本轮数据到达前 | 设备持有 | `0x11`，干净 | `0x11` |
| 网卡写入包数据 | 设备持有 | `0x11`，干净 | `0x42` |
| 网卡发布完成 | CPU 可以接手 | `0x11`，干净 | `0x42` |
| 驱动完成面向 CPU 的 DMA 同步 | CPU 持有 | 旧行已失效 | `0x42` |
| CPU 加载缓冲区 | CPU 持有 | 重新取得 `0x42` | `0x42` |

第三行解释了为什么描述符已经显示完成，直接读数据仍可能看到旧值。答题时要指出两块不同的内存，以及缓存中哪一条行仍有效。在参与一致性的 I/O 路径上，设备写入可以通过一致性互连使 CPU 的旧副本失效，或由平台采取其他方式维持可见性。在非一致路径上，DMA 同步由平台实现所需的缓存维护或数据复制。对本题的干净旧行，失效后重新读取就足够。设备读取 CPU 写过的发送缓冲区时，问题反过来：如果最新值还在 CPU 的脏行里，要在交给设备前使最新值到达设备可见的位置。

缓存维护的最小单位也是本例的陷阱。假定同一条 64 字节行的前 32 字节给设备收包，后 32 字节让 CPU 同时更新另一个对象。如果 CPU 保留一条脏行，写回整行可能把设备刚写入的前半段覆盖；如果直接丢弃整条脏行，后半段 CPU 的修改又可能丢失。两个对象虽然字节范围不重叠，交接时仍会互相影响。因此流式 DMA 区域要使用适合 DMA 的缓冲区，并让每次独立交接的区域避免与其他活跃对象共用边界缓存行。

### 描述符的顺序与缓冲区的交接

下面是 Linux 驱动接收路径的核心片段。题设的设备协议保证 `RX_CPU` 在数据和包长写出后才发布，同一个接收槽始终由一个 CPU 轮询。`slot->desc` 指向一致描述符，`slot->dma` 和 `slot->capacity` 来自初始化时检查成功的流式映射。`consume_packet()` 在返回前完成读取，不保留缓冲区指针；`RX_NOTIFY` 是题设设备的门铃值。

```c
static bool poll_slot(struct device *dev, struct rx_slot *slot,
                      void __iomem *doorbell)
{
    struct rx_desc *desc = slot->desc;

    if (le32_to_cpu(READ_ONCE(desc->owner)) != RX_CPU)
        return false;

    dma_rmb();
    unsigned int len = le32_to_cpu(READ_ONCE(desc->packet_len));
    if (len > 0 && len <= slot->capacity) {
        dma_sync_single_for_cpu(dev, slot->dma, slot->capacity,
                                DMA_FROM_DEVICE);
        consume_packet(slot->buf, len);
        dma_sync_single_for_device(dev, slot->dma, slot->capacity,
                                   DMA_FROM_DEVICE);
    }

    WRITE_ONCE(desc->packet_len, cpu_to_le32(0));
    dma_wmb();
    WRITE_ONCE(desc->owner, cpu_to_le32(RX_DEVICE));
    writel(RX_NOTIFY, doorbell);
    return true;
}
```

`dma_rmb()` 排定 CPU 的观察顺序：先确认设备交还了描述符，再读取设备写的包长。它依赖设备按协议发布完成，单靠 CPU 栅栏无法补救设备提前报告。`dma_sync_single_for_cpu()` 对应表中的数据缓冲区交接，驱动在它之后才碰包数据。循环复用时，驱动结束 CPU 访问后再走面向设备的同步，然后重填描述符，并用 `dma_wmb()` 把字段更新排在交出所有权之前。描述符状态在一致内存里，门铃在 MMIO 中，门铃的顺序要看 `writel()` 等 I/O 接口的保证。异常包长的分支跳过 CPU 对缓冲区的访问，因此这轮只处理描述符。驱动卸载或释放缓冲区时，还要确保设备停止访问，再解除流式映射。

### 用 C 复算何时会读到上一包

下面把物理行简化成其中一个字节。`read_cpu()` 在缓存有效时使用缓存的值，否则重新取数。程序依次比较直接读、完成后同步，以及过早同步并读取。它只复算上面的缓存状态，函数调用顺序由题设给定。

```c
#include <stdbool.h>
#include <stdio.h>

struct Line {
    unsigned memory;
    unsigned cached;
    bool valid;
};

static unsigned read_cpu(struct Line *line)
{
    if (!line->valid) {
        line->cached = line->memory;
        line->valid = true;
    }
    return line->cached;
}

static void sync_for_cpu(struct Line *line)
{
    line->valid = false;
}

int main(void)
{
    struct Line direct = {0x11, 0x11, true};
    struct Line ordered = direct;
    struct Line early = direct;

    direct.memory = 0x42;
    printf("complete, no sync:     0x%02x\n", read_cpu(&direct));

    ordered.memory = 0x42;
    sync_for_cpu(&ordered);
    printf("complete, then sync:   0x%02x\n", read_cpu(&ordered));

    sync_for_cpu(&early);
    (void)read_cpu(&early);
    early.memory = 0x42;
    printf("sync and read early:   0x%02x\n", read_cpu(&early));
    return 0;
}
```

```text
complete, no sync:     0x11
complete, then sync:   0x42
sync and read early:   0x11
```

第三行里，第一次 CPU 读取发生在设备写入之前，把 `0x11` 又装回了缓存。设备后来写入 `0x42`，仍没有使它失效。这个分支说明同步调用放在哪里很重要。诊断真实驱动时，先查三件事：设备拿到的地址是否经 [IOMMU](./microarch-02b-iommu.md#iommu-device-translation) 指向正确页面，设备是否已经完成本轮写入，以及 CPU 的后续读取是否从正确副本取数。改变任一个条件，都可能让 CPU 看不到本轮收到的数据。

::: details 练习｜把描述符和缓冲区都改成一致分配

假定网卡仍按原顺序写数据并交还描述符，且数据缓冲区也改为 `dma_alloc_coherent()` 分配。哪一步可以去掉，哪一步仍有关？

数据缓冲区可直接依靠一致映射的可见性保证，因此不再使用流式映射的 `dma_sync_single_for_cpu()` 和 `dma_sync_single_for_device()`。观察所有权后再读包长和数据的顺序依然有约束，所以仍需按设备协议使用 `dma_rmb()`。设备也必须先写完数据，再交还所有权。
:::

### 交给网卡前写回，收回来后为什么要失效 {#coherence-dma-zicbom}

前面把 `dma_sync_single_for_cpu()` 画成一次缓存交接。现在看 RISC-V 平台怎样实现它。题设采用非一致 DMA，CPU 的缓存与设备在同一个系统可见点交换数据，设备的写入不会自动撤销 CPU 的旧副本。RISC-V 的 Zicbom 扩展以缓存块为单位定义三种维护操作。指令的 `rs1` 提供有效地址，处理器先翻译出对应物理块，再对这块执行操作。

| 指令 | 指定缓存块发生什么 | 在 DMA 交接中解决什么问题 |
| --- | --- | --- |
| `cbo.clean` | 若有改动待写回，将数据送到 CPU 和非一致设备共同可见的位置 | CPU 写过的最新数据可以交给设备，CPU 仍可保有副本 |
| `cbo.inval` | 执行失效语义时，撤销 CPU 一致性范围内的缓存副本 | 设备写过数据后，CPU 后续加载需要重新取得数据 |
| `cbo.flush` | 对同一块原子地执行 clean 再 invalidate | 写回最新数据并撤销当前的副本 |

规范给的是两类访问者共同可见的位置。它不要求每次都一直写到 DRAM 芯片。`cbo.inval` 还受特权环境配置约束，在某些设置下会产生异常或执行 flush 语义。下面假定运行内核的环境已经为 Zicbom 配好相应权限，并且 `cbo.inval` 按失效语义执行。

沿用接收缓冲区的两个值 `0x11`、`0x42`，但给旧状态补上一个细节。CPU 交还缓冲区前，缓存中还有一份脏的旧包，首字节为 `0x11`。如果这个脏副本一直保留，网卡写入 `0x42` 后，CPU 侧可能在稍后替换这块时又把旧包写回。先做 `clean`，能在设备开始写前处理这笔待写回的数据。不过，CPU 缓存中仍可能留着 `0x11` 的干净副本，所以设备完成后还要失效。

| 交接时刻 | CPU 缓存首字节 | 共同可见位置首字节 | 此时谁可处理缓冲区 |
| --- | --- | --- | --- |
| 交给设备之前 | `0x11`，脏 | 旧值可能不同 | CPU 即将结束访问 |
| 面向设备同步完成 | `0x11`，可能仍驻留，已非脏 | `0x11` | 设备可按描述符访问 |
| 网卡完成写入 | 可能仍有干净的 `0x11` | `0x42` | 驱动可以开始面向 CPU 的同步 |
| CPU 侧失效后再次加载 | 重新取得 `0x42` | `0x42` | CPU 可读取新包 |

Linux v6.12 的 RISC-V 非一致 DMA 路径正好把这些步骤放在两个接口中。以启用 CPU 侧同步、采用标准 Zicbom 且无平台专用覆盖的配置为例，`arch_sync_dma_for_device(..., DMA_FROM_DEVICE)` 在设备开始写之前走写回路径，`arch_sync_dma_for_cpu(..., DMA_FROM_DEVICE)` 在驱动接手时走失效路径。发送缓冲区使用 `DMA_TO_DEVICE`，设备只读数据，前一步仍要使 CPU 的修改可见，后一步没有设备写入造成的旧副本要撤销。具体驱动通过 DMA API 交接缓冲区，由平台选择必要的操作。设备完成的判定和描述符顺序仍按上一节处理。

维护范围以块为单位。设平台的维护块长为 64 B，DMA 缓冲区覆盖物理地址 `[0x40567000, 0x40567080)`。如果网卡写了前 100 字节，即使最后一块只包含 36 字节的本包数据，两块都需要维护。下面的汇编给出每次交接要操作的两个地址，假定 `a0` 是缓冲区起点的内核虚拟地址。`clean` 在把描述符交给网卡之前做，`inval` 在收到设备完成以后做。两段之间省略了网卡写入、通知和相应的顺序处理。

```asm
# 向设备交接前
addi t0, a0, 64
cbo.clean (a0)
cbo.clean (t0)

# 收到设备完成后，a0 仍为原缓冲区起点
addi t0, a0, 64
cbo.inval (a0)
cbo.inval (t0)
```

::: details 练习｜交给设备前改做 flush，完成后还需要处理吗

把前两次 `clean` 换成 `flush`，是否可以省掉设备完成后的失效？

如果平台允许 CPU 在设备持有期间推测读入该块，先失效也只能撤销当时的副本。网卡写入前，CPU 仍可能重新缓存旧值。设备完成后再按平台规则同步，才能处理这段时间新装入的旧副本。
:::

## 一致性为什么与微架构安全有关 {#coherence-security}

一致性机制的首要职责是保持程序读写正确，但跨核交接会改变访问延迟和缓存状态。共享内存的 Flush+Reload 例子可以沿同一行理解：观察者先清除候选行；被观察代码随后读取该共享物理行；观察者再测量自己的加载。若这次加载明显更快，说明在测量前有活动使该行重新变得容易取得。缓存一致性让跨核共享的副本和失效能够正确交接，也让访问活动可能留下观察差异。一次快速命中只能支持“行处于某种较近状态”，不能单独证明是谁访问、何时访问，或访问时寄存器里的值是什么。

Prime+Probe 观察的是另一种现象。观察者先占用一组缓存位置，被观察代码访问同组地址后，观察者再检查自己的行是否被替换。它不要求双方持有同一个物理行；关键是组内容量与替换竞争，不应把它误写成一次 MESI 失效。伪共享则由不同字段落入同一行造成真实的写权限交接，通常体现为延迟和吞吐变化，也不自动等于数据内容泄漏。下一步可分别沿[观测方法](./microarch-04b-observation.md)和[共享缓存竞争](./microarch-06a-shared-cache.md)继续分析。

两个线程只写不同字段、却仍需要交接同一条行的情形，见[伪共享](./microarch-01g-false-sharing.md#sharing-layout)。

数据缓存一致性也参与页表项的读取。内核改写一条 PTE 后，各核仍须处理 TLB 中先前保存的翻译。具体过程见[跨核同步旧翻译](./microarch-02a-translation.md#sv39-shootdown)。

## 参考文献

- [Sorin、Hill、Wood 的《内存一致性与缓存一致性入门》，第 2 章的一致性规则、第 6 章的 MOESI 状态与第 8.4 节的 MOSI 目录事务](https://pages.cs.wisc.edu/~markhill/papers/primer2020_2nd_edition.pdf)
- [C11 草案 N1570：原子操作与内存顺序](https://www.open-std.org/jtc1/sc22/wg14/www/docs/n1570.pdf)
- [gem5 Ruby MESI Two Level 的结构、权限和过渡状态](https://www.gem5.org/documentation/general_docs/ruby/MESI_Two_Level/)
- 图 1 来自 gem5 Bootcamp 2024 的《Modeling Cache Coherence in gem5》，本站加了白底、边距及控制器与互连之间的连线。[原图](https://github.com/gem5bootcamp/2024/blob/3ea9b7e3598cd15e8c0ea688fa850249eab0fad5/slides/03-Developing-gem5-models/06-modeling-cache-coherence-imgs/ruby-inside.drawio.svg) · [CC BY 4.0 许可](https://creativecommons.org/licenses/by/4.0/)
- [RISC-V RVWMO 解释材料：存储缓冲转发与允许的 litmus 结果](https://docs.riscv.org/reference/isa/v20260120/unpriv/mm-eplan.html)
- [gem5 v24.1.0.3 的 L1 状态和事务表](https://github.com/gem5/gem5/blob/b9da2bfe1e21f6efa2730edd4e80e58c5d965458/src/mem/ruby/protocol/MESI_Two_Level-L1cache.sm)
- [gem5 v24.1.0.3 的 L2 目录字段和过渡状态](https://github.com/gem5/gem5/blob/b9da2bfe1e21f6efa2730edd4e80e58c5d965458/src/mem/ruby/protocol/MESI_Two_Level-L2cache.sm)
- [RISC-V 的 RVWMO 内存顺序模型](https://docs.riscv.org/reference/isa/unpriv/rvwmo.html)
- [RISC-V 非特权规范，Zalrsc 的保留集合、条件写入和进展保证](https://docs.riscv.org/reference/isa/_attachments/riscv-unprivileged.pdf)
- [RISC-V 非特权规范，Zaamo 的操作数、返回值和内存顺序](https://docs.riscv.org/reference/isa/unpriv/a-st-ext.html)
- gem5 v24.1.0.3 的 AMO 实现。[RISC-V 指令译码](https://github.com/gem5/gem5/blob/b9da2bfe1e21f6efa2730edd4e80e58c5d965458/src/arch/riscv/isa/decoder.isa) · [经典缓存对 SwapReq 的处理](https://github.com/gem5/gem5/blob/b9da2bfe1e21f6efa2730edd4e80e58c5d965458/src/mem/cache/base.cc)
- [RISC-V Zifencei，数据存储和后续取指的同步](https://docs.riscv.org/reference/isa/unpriv/zifencei.html)
- [Linux v6.12 RISC-V 指令缓存同步的系统调用入口](https://github.com/torvalds/linux/blob/v6.12/arch/riscv/kernel/sys_riscv.c) · [按地址空间分派](https://github.com/torvalds/linux/blob/v6.12/arch/riscv/mm/cacheflush.c) · [切入时补做同步](https://github.com/torvalds/linux/blob/v6.12/arch/riscv/mm/context.c)
- [Linux 6.12 动态 DMA 映射指南，收包缓冲区的流式映射与重复使用](https://docs.kernel.org/6.12/core-api/dma-api-howto.html)
- [Linux 6.12 DMA API，一致内存、方向和边界对齐](https://docs.kernel.org/6.12/core-api/dma-api.html)
- [Linux 6.12 内存屏障文档，DMA 描述符所有权和 MMIO 门铃](https://docs.kernel.org/6.12/core-api/wrappers/memory-barriers.html)
- [RISC-V 非特权规范，Zicbom 的缓存块维护操作](https://docs.riscv.org/reference/isa/unpriv/cmo.html) · [Linux v6.12 RISC-V 非一致 DMA 的同步实现](https://github.com/torvalds/linux/blob/v6.12/arch/riscv/mm/dma-noncoherent.c)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>上一篇</small><strong>写入缓存后，数据什么时候送到下一级</strong></span>](./microarch-01e-cache-stores.md){.article-nav-card .article-nav-prev rel=prev}

[<span class="article-nav-text"><small>下一篇</small><strong>两个线程改不同字段，为什么缓存行还会来回传</strong></span>](./microarch-01g-false-sharing.md){.article-nav-card .article-nav-next rel=next}

</nav>
