---
title: 未命中次数相同，为什么内存等待更长
description: 用拆包例题理解读缓冲和重试，再从 DRAM 的行缓冲推算不同调度规则下的列读和返回时刻。
date: '2026-11-25'
tags: [微架构安全, 共享资源, 内存控制器, 测量方法]
book: microarch-00-intro
---

[上一节的计数例题](./microarch-06a-shared-cache.md#llc-evidence)说明，下级接收的读请求数相同，返回时间仍可能不同。本节给 A 两笔已经确定会穿过 LLC 的读取。无论 B 是否同时运行，A 都只有这两笔未命中，读出的数据也相同。接下来追踪每笔请求进入内存控制器、被选中、发出列读以及数据就绪的时刻。

[[toc]]

## 把一次等待拆成排队和服务

请求离开缓存后，还会经过互连、控制器和内存接口。某些接口每个周期能接收或发送的工作有限，控制器要保存未完成请求并决定先做哪一笔。等待可以发生在请求已进队列、尚未获得服务的阶段，也可以发生在服务开始以后。区分这两段，需要给每笔请求记三个时刻。

<div role="region" aria-label="一次请求的三个时刻" style="max-width:100%; overflow-x:auto">

| 记号 | 本节中的含义 |
| --- | --- |
| 到达 | 请求进入共享等待队列 |
| 开始 | 获得本节模型中的服务位置 |
| 完成 | 本笔服务结束，数据可返回 |

</div>

完成减到达是这段路径上的响应时间，也等于到达到开始的排队时间加上开始到完成的服务时间。这里从共享端口的入口开始计时，尚未纳入核心、缓存和互连的其他阶段。

## 按到达顺序算一个满载区间

假设只有一个服务位置，请求按先来先服务，任何一笔开始后都占四个周期。队列容量足够，已经开始的一笔不能被插队打断。时间从 0 开始，记 `[3, 7)` 为从 3 开始到 7 完成。

A 的两笔请求分别在周期 3 和 10 到达。可把它们理解为已知地址的独立读取，两次到达由题设固定。单独运行时，它们在 `[3, 7)` 和 `[10, 14)` 完成服务，响应时间各为 4。

加上 B。B 有三笔请求在周期 0、1、2 到达，按 FIFO 放在 A 的第一笔之前。

<div role="region" aria-label="固定服务时间下的队列" style="max-width:100%; overflow-x:auto">

| 请求 | 到达 | 获得服务的区间 | 排队时间 | 响应时间 |
| --- | ---: | --- | ---: | ---: |
| B0 | 0 | `[0, 4)` | 0 | 4 |
| B1 | 1 | `[4, 8)` | 3 | 7 |
| B2 | 2 | `[8, 12)` | 6 | 10 |
| A0 | 3 | `[12, 16)` | 9 | 13 |
| A1 | 10 | `[16, 20)` | 6 | 10 |

</div>

周期 3 时，B0 正在服务，B1 和 B2 在等待，A0 排在它们之后。周期 10 时，B2 正在服务，A0 又排在 A1 之前。A 发出的仍是两笔请求，每笔占用服务位置的时间也都是 4。A 的第一笔响应延长了 9 周期，第二笔延长了 6 周期，都来自到达后的排队。

把两笔响应时长相加，独占时是 8，共享时是 23。这是两个请求等待时间的和。若问题是从第一笔到达到最后一笔完成的程序窗口，则应算 `14 - 3 = 11` 与 `20 - 3 = 17`。第一笔还未返回时，第二笔已经到达，两段等待有所重叠。由两个时间口径得出的差值不同。

## 从控制器端口走到 DRAM {#memory-controller}

图 1 取自 gem5 Bootcamp。控制器在中央，读队列和写队列各自保存已经接受的请求。把图左侧的省略号接回前一课的 LLC 和互连，把右侧接到 DRAM 接口。左侧决定一笔请求能否进来，右侧决定它何时能发出命令。两边都可能使请求等待。

<figure class="lesson-figure">
<a href="/microarch/gem5-memory-controller.png" aria-label="查看 gem5 内存控制器框图"><img src="/microarch/gem5-memory-controller.png" alt="gem5 内存控制器位于内存系统中，内部有独立的读队列和写队列，左右分别连接上游和内存接口" width="820" height="260" style="filter: grayscale(1); background-color: white" loading="lazy" decoding="async"></a>
<figcaption>图 1　从 gem5 Bootcamp 讲义第 10 页裁出的内存控制器原图。数字用于区分排队请求，正文以 A0、A1、B0、B1 标记例题中的请求。</figcaption>
</figure>

下表沿 gem5 v24.1.0.3 的普通单通道 `MemCtrl` 说明接口。**突发传输**（burst）是一次列读或列写在数据总线上连续传送的一组数据。上层送来一个包，控制器可能要拆成多个突发粒度的条目。例如突发大小为 64 字节时，起始地址在突发边界上的 64 字节请求只需要一个条目，同样长度的请求若从边界后 32 字节开始，就跨了两个突发。

<div role="region" aria-label="控制器各部件保存的状态" style="max-width:100%; overflow-x:auto">

| 位置 | 保存的状态 | 如何推进请求 |
| --- | --- | --- |
| 控制器输入端 | 上层包的地址、大小和读写类型 | 计算需要的条目数，检查对应队列是否有空位 |
| 读队列与写队列 | 内部 `MemPacket`，含源请求、进入时间、地址、大小及译出的 rank、bank、row | 按读写方向、优先级及内存状态挑选，读请求也可能由覆盖它的待写条目满足 |
| DRAM 接口 | 每个存储体当前打开的行，允许读、写、激活及预充电的最早时刻 | 把请求排成行命令和列命令，并给出数据可用时间 |
| 返回队列 | 已调度读突发及其 `readyTime` | 数据就绪后处理返回。上层包拆成多个突发时，等各部分完成才回复 |

</div>

在选定实现中，读侧容量把等待调度的读项与已调度、仍在返回队列里的读项一起计入。例如读缓冲上限是 32 项，读队列占 29，返回队列占 2，再来一个需要两项的包就会被拒绝，因为 $29 + 2 + 2 > 32$。包仍留在上游，要等控制器腾出位置并通知重试。控制器内部从成功进入开始计算的延迟，不会包含这段入队以前的等待。[缓存的 MSHR](./microarch-01a-mshr.md#mshr-trace) 追踪的是更上游的缓存行事务，也可能因为该事务不能前进而占用更久。

### 一个 64 字节读包怎样分成两项 {#memory-read-retry}

沿用 64 字节突发大小。上游现在送来一个从物理地址 `0x1650` 开始的 64 字节读包。它距当前突发边界 `0x1640` 有 16 字节。余下的 48 字节落在当前突发中，另 16 字节落在下一个突发中。控制器按下面两个范围处理，区间右端不包含在请求里。

<div role="region" aria-label="64 字节读包的切分" style="max-width:100%; overflow-x:auto">

| 读项 | 要读的字节范围 | 所在的突发块 |
| --- | --- | --- |
| 第一项，48 字节 | `[0x1650, 0x1680)` | `0x1640` |
| 第二项，16 字节 | `[0x1680, 0x1690)` | `0x1680` |

</div>

一次读包的入队检查按需要的两项一起做。接着用同一个 32 项读缓冲例子。假定这个读包没有可由待写项满足的部分，且期间没有其他新请求进来。

<div role="region" aria-label="读缓冲容量与重试" style="max-width:100%; overflow-x:auto">

| 事件 | 等待调度 | 等待返回 | 两项能否同时进入 |
| --- | ---: | ---: | --- |
| 上游第一次送来读包 | 29 | 2 | 否，共需要 33 项 |
| 一条旧读项被调度 | 28 | 3 | 否，共需要 33 项 |
| 一条旧读项的数据就绪并处理返回 | 28 | 2 | 可以，共需要 32 项 |

</div>

第二行只把一条旧读从读队列移到了返回队列，因此并未腾出读缓冲容量。第三行才移除一项。这个版本的 `MemCtrl` 在处理读返回后通知等待的上游重试。通知表示可以再试一次，实际接收仍要重新核对该包需要的条目数。本例重试成功后，读队列从 28 项增到 30 项，返回队列仍有 2 项。

拆包后，两个读项分别参加调度。它们关联到原来的系统读包，并共用一份分段计数。假设两部分数据分别在第 20 和第 25 周期就绪，第一部分先把已完成数增加到 1。第 25 周期收到另一部分后，已完成数才等于 2，控制器得以安排原包的响应。上游实际看到响应的时刻还会受控制器配置的响应延迟和返回路径影响。

### 写队列覆盖了部分读包，还要发几次列读 {#memory-write-queue-read}

仍读 `[0x1650, 0x1690)`。这次假定读包已通过容量检查，控制器的写队列有一条尚未调度的待写项，覆盖 `[0x1680, 0x16a0)`。它来自一笔已经被控制器接收的写请求。一个拆出的读项能否跳过 DRAM 调度，要看其**整个字节范围**能否由一条待写项覆盖。

<div role="region" tabindex="0" aria-label="读包各项与写队列的覆盖关系" style="max-width:100%; overflow-x:auto">

| 读项 | 与待写项的关系 | 控制器动作 |
| --- | --- | --- |
| `[0x1650, 0x1680)` | 属于另一个突发块 | 加入读队列，仍要等 DRAM 调度 |
| `[0x1680, 0x1690)` | 完全落在 `[0x1680, 0x16a0)` 中 | 记为已满足，不为它发列读 |

</div>

在 gem5 v24.1.0.3 的 `addToReadQueue` 中，控制器先用对齐的突发地址查写队列索引，再比较写项的起止地址。拆包辅助项 `BurstHelper` 一开始就把写队列满足的那一项计入 `burstsServiced`。当第一项的 DRAM 时序完成，完成数从 1 增到 2，控制器才安排原来的 64 字节响应。如果两个读项都被覆盖，则直接走控制器的前端响应路径，无须为此读包安排 DRAM 列读。

#### 写队列能满足一部分，入队检查为何仍可能失败 {#memory-forward-admission}

把上面的覆盖关系放回 32 项读缓冲的容量例子。等待调度有 29 项、等待返回有 2 项，只剩一个位置。这个读包跨两个突发，理论上其中一项会由写队列覆盖，最终只需把另一项放入读队列。

在选定的 gem5 版本中，接收路径先按包的起始偏移和大小算出需要两项，再用这两项检查读缓冲容量。此时 `29 + 2 + 2 = 33`，超过上限，包被拒绝。写队列覆盖判断发生在包通过容量检查之后，所以这一次还没有机会用覆盖结果减少实际排队的读项。

一条旧读完成并退出返回队列后，假设其他状态均不变，重试时占用为 `29 + 1`。这次 `29 + 1 + 2 = 32`，可以接收。控制器随后检查覆盖关系，把第一项放入读队列，第二项记为已由写队列满足。实际新增的待读项为 1。这个例子说明接收时的容量预算和接收后实际需要排队的项数可以不同。

::: details 练习｜只剩一项时改成对齐读取

仍有 29 项等调度、2 项等返回。把新请求改为从 `0x1680` 开始的 16 字节读取，并保持写队列覆盖该范围。容量检查需要几项，结果如何？

读包只落在一个 64 字节突发块内，需要一项。检查得到 `29 + 2 + 1 = 32`，可以接收。随后覆盖检查成功，该读包无需安排 DRAM 列读。
:::

这里的写队列描述的是 gem5 的**时序模型**。接收写包时，`accessAndRespond` 已更新模拟内存的数据。稍后调度的写突发负责模拟 DRAM 的传输时序。读路径用写队列判断可省掉哪些读突发，形成响应时再对原始读包执行数据访问。要解释真实控制器，仍需核对其写数据实际保存在何处、如何交给读路径。

::: details 练习｜只覆盖后半段的 8 字节

把待写项改为 `[0x1688, 0x16a0)`。第二个读项和待写项仍在同一个突发块。这次控制器给原读包安排几次列读？

第二个读项还包含 `[0x1680, 0x1688)`。覆盖检查失败，因此两个读项都进入读队列，分别安排一个突发读。控制器不会再把第二项切成已覆盖和未覆盖的更小片段。
:::

### 只写几个字节，ECC 控制器为什么先读 {#memory-ecc-partial-write}

一笔控制器写请求会发出哪些 DRAM 命令，取决于它覆盖的范围。以 AMD 7 Series 的可选 ECC 内存控制器为例，普通整突发写带来完整的新数据，控制器直接从写数据缓冲取值、生成 ECC，再交给 DRAM。若来的是带掩码的部分写，本次没有写到的字节必须保留，而 ECC 校验位要覆盖合并后的数据。

#### 读回的数据在哪里等写命令

这个控制器的用户接口用 `wr_bytes` 提交部分写，`app_wdf_mask` 随写数据指出哪些字节要保留。开启 ECC 时，DRAM 侧的掩码不承担这项更新。控制器在内部合并数据，然后带上新校验位写出。

| 部件 | 保存或接收什么 | 何时交给下一步 |
| --- | --- | --- |
| 命令队列 | 目标地址和 `wr_bytes` 命令 | 先发读，原命令留在队列等待旧数据 |
| 读响应队列 | 读改写标记和缓冲地址 `data_buf_addr` | 读回来后，把数据送 ECC 解码路径，供原命令定位这次返回 |
| ECC 数据缓冲 | 解码并按条件纠正后的旧数据 | 原命令发现旧数据已到，参与写命令仲裁 |
| 合并和 ECC 生成逻辑 | 旧数据、写缓冲中的新数据和字节掩码 | 写获准后按字节合并，为结果生成新校验位，交给 DRAM |

前两行是一笔内部读。使用方发来的是写请求，因此这次读回不会通过普通读数据有效信号 `app_rd_data_valid` 交给使用方。返回先经 ECC 解码，再保存在 ECC 数据缓冲里。控制器保留原写命令，凭读响应中的缓冲地址把读到的内容与正确的写数据配对。

#### 沿突发中的一个拍算合并结果

只看一个突发中的一拍。数据为 64 位，另有 8 位 ECC。按地址从低到高列出八个数据字节，假定这次只更新字节 1 和字节 5，下标从 0 开始。字节 2 在 DRAM 中读成了 `31`，启用纠错后的旧值为 `30`。其他数据与校验状态正常。下列字节值都用十六进制表示。

| 读取或写入的阶段 | 字节 0 | 字节 1 | 字节 2 | 字节 3 | 字节 4 | 字节 5 | 字节 6 | 字节 7 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 从 DRAM 读回的数据 | 10 | 20 | 31 | 40 | 50 | 60 | 70 | 80 |
| ECC 缓冲中已纠正的旧数据 | 10 | 20 | 30 | 40 | 50 | 60 | 70 | 80 |
| 写数据缓冲提供的有效字节 | — | A1 | — | — | — | B5 | — | — |
| 送给编码器的合并数据 | 10 | A1 | 30 | 40 | 50 | B5 | 70 | 80 |

新 ECC 根据最后一行的全部八个字节计算。若跳过解码，直接合并第一行，再为 `31` 生成匹配的新校验位，就会把本来可纠正的错误值当成正确内容写回。校验位怎样定位这类单比特错误，可对照[八位码字的手算](./microarch-07a-rowhammer.md#rowhammer-ecc-codeword)。下面的 C11 模型从**已纠正的旧字节**开始，复算掩码合并。掩码中的 1 表示保留旧值。

```c
#include <stdint.h>
#include <stdio.h>

int main(void)
{
    const uint8_t old_data[8] = { 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80 };
    const uint8_t new_data[8] = { 0, 0xa1, 0, 0, 0, 0xb5, 0, 0 };
    const unsigned keep = 0xdd;
    uint8_t merged[8];

    /* A set mask bit preserves the corrected old byte. */
    for (unsigned i = 0; i < 8; ++i)
        merged[i] = (keep & (1u << i)) ? old_data[i] : new_data[i];

    for (unsigned i = 0; i < 8; ++i)
        printf("%s%02X", i == 0 ? "" : " ", (unsigned)merged[i]);
    putchar('\n');
    return 0;
}
```

```text
10 A1 30 40 50 B5 70 80
```

::: details 练习｜再更新一个字节，哪些旧数据仍要读

保持表中的旧数据，令本次写入还把字节 2 更新成 `C2`。掩码怎样变？送入 ECC 编码器的八个字节是什么？

字节 2 现在也取新值，把保留掩码的第 2 位清零，`0xdd & ~(1u << 2)` 得到 `0xd9`。合并结果为 `10 A1 C2 40 50 B5 70 80`。字节 0、3、4、6、7 仍然取自旧数据，所以这笔部分写仍需等读回。编码器用合并后的八个字节重新生成 ECC。
:::

#### 两笔部分写能不能把读集中在一起

在这个实现中，单笔部分写至少需要一次 DRAM 读和一次 DRAM 写。若队列里有两笔部分写去不同的 rank-bank，控制器可以在条件允许时先发两次读，再发两次写，减少数据总线改变方向的次数。如果两笔去同一个 rank-bank，手册说明读改写事务会串行执行，即先完成第一笔的读和写，然后才做第二笔的读和写。即便两笔写的是不同地址，去同一个 rank-bank 仍会触发这个限制。

::: details 练习｜同一 rank-bank 的两笔请求都改成整突发写

按命令队列顺序处理两笔请求，忽略已经打开哪一行和其他业务。由同一 rank-bank 的部分写改成两笔整突发写后，读命令和数据总线转向各少了多少？

原来是读、写、读、写，需要两次读，四次传输之间有三次方向切换。改为整突发写后只剩两次写，从第一笔开始到第二笔结束不再切换方向。少的是两次读和三次方向切换。实际节省的周期数还要看行状态、总线时序和仲裁。
:::

### 纠正了一次读取以后，控制器何时修复内存 {#memory-ecc-scrub-model}

读回的一个码字可以在控制器里被纠正，内存中的那一份却要等一次写回才会改变。把纠错过程缩成八位教学码字。第 1、2、4 位是分组校验，第 8 位是整字偶校验。第 3、5、6、7 位保存四位数据。位置从 1 起数，在 C 程序里映射到从 0 起数的位。对收到的码字，把第 1 至 7 位中所有为 1 的位置编号异或，可得到三位综合征。再对八位一起查奇偶。只有综合征与整字奇偶一起判断，才能在最多两位出错的题设下区分单错与双错。

取初始码字 `0x66`，按位置 1 至 8 写为 0、1、1、0、0、1、1、0。翻转第 5 位后读到 `0x76`。此时综合征是 5，整字为奇数个 1，控制器把第 5 位翻回并返回 `0x66`。两份码字暂时不同：请求者拿到正确值，内存仍留着 `0x76`。

AMD Versal 内存控制器 PG313 的读时修复会安排对同一地址的读改写。安排修复与真正写回之间，该地址可能已经被普通写入更新，所以修复需要重新读取。下面的 C11 模型只处理明确给定的码字错误，并假定修复的重新读取和可能的写回之间没有并发写入。它不访问真实内存控制器。

保存为 `ecc_scrub.c`，执行 `gcc -std=c11 -O2 -Wall -Wextra ecc_scrub.c -o ecc_scrub` 后运行。

```c
#include <stdint.h>
#include <stdio.h>

enum Status { CLEAN, CORRECTED, UNCORRECTABLE };

static const char *const status_name[] = {"clean", "corrected", "uncorrectable"};

static enum Status decode(uint8_t received, uint8_t *result)
{
    unsigned syndrome = 0, parity = 0;
    *result = received;
    for (unsigned position = 1; position <= 8; ++position) {
        if (!(received & (1u << (position - 1))))
            continue;
        parity ^= 1;
        /* Bit 8 checks the entire word, but does not enter the group syndrome. */
        if (position <= 7)
            syndrome ^= position;
    }
    if (parity == 0)
        return syndrome == 0 ? CLEAN : UNCORRECTABLE;

    /* With at most two faults, odd parity means exactly one bit to repair. */
    const unsigned position = syndrome ? syndrome : 8;
    *result ^= (uint8_t)(1u << (position - 1));
    return CORRECTED;
}

static void scrub(const char *label, uint8_t *memory)
{
    uint8_t decoded;
    /* Re-read the current word; never write back a saved demand response. */
    const enum Status status = decode(*memory, &decoded);
    if (status == CORRECTED)
        *memory = decoded;
    printf("%s: %s, stored=0x%02x\n", label, status_name[status], (unsigned)*memory);
}

int main(void)
{
    uint8_t memory = 0x76, returned;
    const enum Status status = decode(memory, &returned);
    printf("demand: %s, returned=0x%02x, stored=0x%02x\n",
           status_name[status], (unsigned)returned, (unsigned)memory);

    uint8_t unchanged = memory;
    uint8_t overwritten = 0x00; /* A normal store already wrote a new clean codeword. */
    uint8_t double_fault = memory ^ (1u << 5);
    scrub("same word", &unchanged);
    scrub("after normal write", &overwritten);
    scrub("two faults", &double_fault);
    return 0;
}
```

```text
demand: corrected, returned=0x66, stored=0x76
same word: corrected, stored=0x66
after normal write: clean, stored=0x00
two faults: uncorrectable, stored=0x56
```

::: details 练习｜普通写入先完成，随后旧修复请求才到

第一次需求读已经返回纠正后的 `0x66`。普通写入先把当前码字改成 `0x00`，修复随后才开始。直接写入保存的旧结果会发生什么？重新读取又会得到什么？

直接写回 `0x66` 会覆盖新数据。重新读取 `0x00` 时，综合征和整字偶校验均正常，模型不执行纠错写回，保留 `0x00`。若等待读取期间当前码字又出现两个错误位，则应报告不可纠正，不能把综合征当单错位置使用。不同控制器对重读和写回的并发约束，应查其具体接口说明。
:::

## 打开的一行为什么会改变服务顺序 {#memory-row}

一个内存通道有一组命令与数据通路。通道内可有多个 **rank**，每个 rank 是一起响应命令的一组器件。**bank**（存储体）是 rank 内可分别打开行的单位。**row**（行）指定存储体内一整行，列地址再从该行中选出要传输的部分。同一个 bank 的**行缓冲**保留当前激活的一行。存储体能否直接访问目标列，要看请求中的 row 和当前打开的行是否相同。

<div role="region" aria-label="行状态与 DRAM 命令" style="max-width:100%; overflow-x:auto">

| 目标 bank 的状态 | 访问目标列之前需要做什么 |
| --- | --- |
| 打开的就是目标行 | 等列命令与共享总线允许，发 `RD` |
| 当前没有打开的行 | 发 `ACT` 激活目标行，等到行到列的最小间隔满足，再发 `RD` |
| 打开了另一行 | 先用 `PRE` 关闭旧行，再发 `ACT` 打开新行，最后发 `RD` |

</div>

列命令可发的时刻还会受先前命令、总线方向切换和刷新影响。例如 bank 里虽然打开了目标行，它仍可能要等列命令的最早允许时间，不能立即跟上当前可用的总线时隙。另一个 bank 的激活则可能提前完成，准备时间与正在传输的数据重叠。

gem5 默认的 `frfcfs` 会检查这些条件。在选定的读写队列和优先级内，源码遍历候选，优先找能接上目标时隙的行命中。如果暂时没有这样的命中，也会判断某些 bank 的 `PRE`／`ACT` 能否提前完成，以及哪一项最早能推进。选择策略比较的是具体时刻和资源，不能从“行命中”三个字直接推出总会先服务。下面先去掉这些额外变量，只保留后到的行命中可以先发这一条规则。

### 从物理地址算出行，再排请求 {#memory-address-mapping}

仍让 A 有两笔已经越过 LLC 的读请求，B 也提交两笔读请求。为便于手算，题设只用一个通道、一个 rank，地址低 6 位是 64 字节突发内偏移，接着 2 位选列，再用 1 位选 bank，高位选 row。这是下表使用的地址映射。实际 gem5 的映射由 `addr_mapping` 及通道、行缓冲等参数共同决定。

<div role="region" aria-label="四个读请求的地址解码" style="max-width:100%; overflow-x:auto">

| 请求 | 到达时刻 | 物理地址 | bank | row | 列 |
| --- | ---: | --- | ---: | ---: | ---: |
| A0 | 0 | `0x1600` | 0 | 11 | 0 |
| A1 | 1 | `0x1640` | 0 | 11 | 1 |
| B0 | 2 | `0x1400` | 0 | 10 | 0 |
| B1 | 3 | `0x1440` | 0 | 10 | 1 |

</div>

以 `0x1640` 为例，`0x1640 >> 6 = 0x59`。`0x59` 的最低两位是 1，下一位是 0，剩余位是 `0xb`，因此地址落在 bank 0、row 11、列 1。A0、A1 是不同的 64 字节块，却可以共用同一个已打开的 DRAM 行。

读数时要注明在哪一层说「命中」。A0、A1 都已越过 LLC，所以在缓存层没有取得所需数据。若 A0 先把 row 11 打开，A1 到达 DRAM 时仍可能命中行缓冲。这一笔需要列读，行激活的计数可以不变。第七章再从[字线和存储单元](./microarch-07a-rowhammer.md#先看-dram-阵列里的行和单元)解释为什么区分列读和开行。

假设先前的工作使 bank 0 保留着 row 10，端口在第 4 周期才开始从这批请求选取。所有请求只读、同优先级，每笔都占一个串行服务位置直到完成。若目标行已经打开，从选中到数据可用花 2 周期。行冲突时另加 `PRE` 的 2 周期和 `ACT` 到列命令的 3 周期，总共 7 周期。处理完成后保留最后打开的一行。这组数值只用来复算调度影响。

<div role="region" aria-label="FIFO 与行命中优先的返回时刻" style="max-width:100%; overflow-x:auto">

| 规则 | 第 4 周期先选谁 | 其余完成顺序 | A0、A1 完成时刻 | 最后一笔完成 |
| --- | --- | --- | --- | ---: |
| FIFO | A0，先关闭 row 10，再打开 row 11 | A1、B0、B1 | 11、13 | 22 |
| 行命中优先，同类先到先选 | B0，直接读 row 10 的列 | B1、A0、A1 | 15、17 | 17 |

</div>

第一行先支付一次换行成本。A0 从 4 到 11，A1 沿用 row 11，于 13 完成。B0 得重新打开 row 10，于 20 完成，B1 再用 2 周期。第二行的 B0、B1 在 6、8 完成，随后只切换一次行，A0、A1 因此到 15、17 才完成。两条规则下 A 都有两次 LLC 未命中，而且读出同样的数据。行命中优先使整批提前 5 周期结束，A 的两笔却各晚了 4 周期。若只报告整批完成时间，就看不出 A 的等待增加。

### 一个物理地址怎样先选通道，再选行 {#memory-channel-interleave}

上面的单通道题已经把请求送到了一个控制器。若机器有多个控制器，中间还多了一层选择。互连根据各控制器声明的地址范围决定该从哪个端口发送。控制器内的 DRAM 接口再把请求解成 rank、bank 和 row。即使两个请求的行号一样，也要同时比较通道、rank 和 bank，才知道它们是否共用一个行缓冲。

以 gem5 v24.1.0.3 的 `ChanneledMemory` 和 `RoRaBaCoCh` 为例，设物理内存从 0 开始，两个通道按 128 B 交织，不用异或。第一个 128 B 送通道 0，第二个送通道 1，然后交替。题设每次 DRAM 突发是 64 B，每行缓冲容纳四个突发，每通道两个 rank，每 rank 四个 bank，示例中的行号都在有效范围内。这组尺寸用于手算。gem5 会按照实际配置计算通道交织位置和突发、行缓冲等参数。

| 物理地址位 | 字段 | 在这道题里的用途 |
| --- | --- | --- |
| `[5:0]` | 突发内偏移 | 决定 64 B 中的字节位置 |
| `[6]` | 列号的低位 | 同一个 128 B 条带内有两个突发 |
| `[7]` | 通道 | 互连用它选控制器端口 |
| `[8]` | 列号的高位 | 同一行的另外两个突发在本通道的下一个条带 |
| `[10:9]` | bank | 选四个存储体中的一个 |
| `[11]` | rank | 在本通道选一组 DRAM 芯片 |
| `[12]` 及以上 | row | 选该 bank 内的一行 |

尽管映射名字的右端是 `Ch`，一个条带比一次突发大时，仍有列号的低位处在通道位下面。在控制器内部，`getCtrlAddr()` 先把交织的地址范围压成连续的本地地址。对本题，保留物理地址的低七位，将第 7 位以上的部分下移一位，恰好去掉通道位。然后除以突发大小，得到本地突发编号。依次取余并整除四列、四个 bank、两个 rank，就能算到行号。实际 `decodePacket()` 只需要从地址确定调度用的 rank、bank、row，表里还单列了被剥离的突发列号，便于解释相邻地址的关系。

以 `0x1700` 为例，地址的第 7 位为 0，送通道 0。压紧得到 `0x0b80`，除以 64 得 46。`46 % 4 = 2`，是第 2 列。去掉列号后得到 11，故 `11 % 4 = 3`，目标为 bank 3。再除以 4 得 2，说明 rank 为 0、row 为 1。

| 物理地址 | 通道 | 本地地址 | 列 | bank | rank | row |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| `0x1600` | 0 | `0x0b00` | 0 | 3 | 0 | 1 |
| `0x1640` | 0 | `0x0b40` | 1 | 3 | 0 | 1 |
| `0x1680` | 1 | `0x0b00` | 0 | 3 | 0 | 1 |
| `0x1700` | 0 | `0x0b80` | 2 | 3 | 0 | 1 |
| `0x1800` | 0 | `0x0c00` | 0 | 0 | 1 | 1 |
| `0x2600` | 0 | `0x1300` | 0 | 3 | 0 | 2 |

若 `0x1600` 的读取打开了通道 0、rank 0、bank 3 的第 1 行，且中间没有关行，读 `0x1640` 和 `0x1700` 都可使用该行。`0x1680` 虽然有完全相同的本地地址，其状态归通道 1 管理。`0x1800` 与原请求共享通道，但会查另一个 rank 的 bank。`0x2600` 则命中同一个 bank 的地址范围，却需要不同的行。把这些地址交给调度器之前，先分清哪些请求可能共用行缓冲，以及哪些只共用上游互连或通道总线。

下面的 C11 程序复算表中的地址。最后再把交织粒度改成 64 B。`channel_bit` 是通道选择位的位置，另一份配置只改这一项，控制器的几何尺寸保持不变。

```c
#include <stdio.h>

static void decode(unsigned address, unsigned channel_bit)
{
    const unsigned low_mask = (1u << channel_bit) - 1;
    const unsigned channel = (address >> channel_bit) & 1;
    /* Remove the channel-selection bit before decoding the local address. */
    const unsigned packed = (address & low_mask) | ((address >> 1) & ~low_mask);
    const unsigned burst = packed / 64;
    const unsigned column = burst % 4;
    const unsigned after_column = burst / 4;
    const unsigned bank = after_column % 4;
    const unsigned after_bank = after_column / 4;
    const unsigned rank = after_bank % 2;
    const unsigned row = after_bank / 2;

    printf("0x%04x: ch=%u local=0x%04x col=%u bank=%u rank=%u row=%u\n",
           address, channel, packed, column, bank, rank, row);
}

int main(void)
{
    const unsigned addresses[] = {0x1600, 0x1640, 0x1680, 0x1700, 0x1800, 0x2600};
    for (unsigned i = 0; i < sizeof addresses / sizeof addresses[0]; ++i)
        decode(addresses[i], 7);

    puts("64 B stripe:");
    decode(0x1640, 6);
    decode(0x1680, 6);
    return 0;
}
```

```text
0x1600: ch=0 local=0x0b00 col=0 bank=3 rank=0 row=1
0x1640: ch=0 local=0x0b40 col=1 bank=3 rank=0 row=1
0x1680: ch=1 local=0x0b00 col=0 bank=3 rank=0 row=1
0x1700: ch=0 local=0x0b80 col=2 bank=3 rank=0 row=1
0x1800: ch=0 local=0x0c00 col=0 bank=0 rank=1 row=1
0x2600: ch=0 local=0x1300 col=0 bank=3 rank=0 row=2
64 B stripe:
0x1640: ch=1 local=0x0b00 col=0 bank=3 rank=0 row=1
0x1680: ch=0 local=0x0b40 col=1 bank=3 rank=0 row=1
```

::: details 练习｜`0x1600` 和 `0x1640` 还能共用打开行吗

改用 64 B 交织时，`0x1600` 仍送通道 0，`0x1640` 却改送通道 1，所以两个请求要分别看各通道的打开行。物理地址相差一条缓存行，是否同属一行缓冲由具体映射决定。
:::

### 两个存储体怎样共用一条数据总线 {#memory-bank-overlap}

上一题的请求都落在同一个 bank，并按题设逐笔完成。现在仍用原来的地址映射，在同一通道、同一 rank 内安排两个读请求。A 读 `0x1600`，它在 bank 0 的第 11 行。B 读 `0x1700`，相差的 `0x100` 恰好改变了选 bank 的那一位，因此落在 bank 1 的第 11 行。两者的行号相同，各自对应独立的行缓冲。题设 bank 0 已打开第 11 行，bank 1 尚未激活任何行。

控制器为每个 bank 记录当前打开的行及列命令最早可发的时刻。它还要为整个通道安排数据传输。以本篇对照的 gem5 为例，`Bank::openRow` 和 `Bank::rdAllowedAt` 分别对应前两项。在安排列读时，DRAM 接口会同时考虑 bank 的列命令约束和下一次突发可用的时刻。列读确定下来后，还会根据 bank group 等条件更新后续命令的最早时刻。本题只保留打开行的等待与共享数据总线的约束。

设 A、B 都在第 0 周期进入队列，A 的列读端口到第 2 周期才可用。命令接口每周期至多接收一条命令，允许在第 1 周期向 bank 1 发 `ACT`。从 `ACT` 到列读至少隔 3 周期。每条 `RD` 在发出 4 周期后开始送数据，连续占用数据总线 4 周期。区间右端表示整笔突发已经传完。

| 周期或区间 | bank 0 的 A | bank 1 的 B | 通道的数据总线 |
| --- | --- | --- | --- |
| 1 | 第 11 行保持打开 | 发 `ACT`，准备第 11 行 | 空闲 |
| 2 | 发 `RD` | 激活后的等待尚未结束 | A 预约 `[6, 10)` |
| 4 | 等数据开始返回 | 已满足激活到列读的间隔 | B 若现在发 `RD`，其 `[8, 12)` 会和 A 重叠 |
| 6 | 开始传输 A 的数据 | 发 `RD` | B 预约紧接 A 的 `[10, 14)` |
| 10 | A 的突发传完 | 开始传输 B 的数据 | 从 A 切到 B |
| 14 | 已完成 | B 的突发传完 | 空闲 |

B 的行准备在 A 传完前已经结束。计算 B 的最早列读时，要取两个下限中的较大者。行准备要求第 4 周期以后（含第 4 周期），数据总线要求 B 第一个数据不早于第 10 周期，所以 B 的 `RD` 至少要等到 `10 − 4 = 6`。第 4 到第 6 周期之间的等待来自通道上的传输安排。表中的第 14 周期只表示 DRAM 突发结束，送回上游仍要算控制器和互连的延迟。

把 A 的列读推迟到第 4 周期，其他参数和命令接口限制不变。B 的 `ACT` 仍在第 1 周期发出，第 4 周期行已准备好；A 在第 4 周期发 `RD`，预约数据总线 `[8, 12)`。若控制器按 A 先、B 后安排列读，B 的数据不能早于第 12 周期开始，因此 B 最早在第 8 周期发 `RD`，传输区间为 `[12, 16)`。B 的行准备没有变，等待却随 A 的总线预约延长。

此题把 A 先于 B 发列读写进调度条件。若允许控制器重新选择顺序，就必须先给出新的命令安排，再检查每个 bank 的约束和数据区间是否冲突；不能直接把旧表中的完成时刻搬过去。不同 bank 能重叠行准备，通道上仍只有题设的一条数据总线。

#### 两次读都命中打开行，为什么还要看存储体组 {#memory-bank-group}

一个 rank 中的 bank 可以各自保持打开的行。带 **bank group（存储体组）** 的 DRAM 接口还对同组的连续命令施加额外时序约束。所以「两个请求位于不同 bank」只说明它们有不同的行缓冲，还不能决定两条列读命令的间隔。gem5 v24.1.0.3 给每个 bank 记录 `bankgr`。建立 rank 时，对启用了存储体组的配置，模型以 `bank % bank_groups_per_rank` 赋值。发出一条 `RD` 后，模型为同 rank 的同组 bank 使用 `tCCD_L` 更新下一次读命令的最早时刻。异组走较短的突发间隔路径。`rdAllowedAt` 保留已有约束和新下限中较晚的一个。

沿用[通道交织例题](#memory-channel-interleave)的 128 B 配置。现在为每个 rank 的四个 bank 设置两个组，bank 0、2 属于组 0，bank 1、3 属于组 1。三个候选地址都落在通道 0、rank 0 的第 1 行。设它们各自的 bank 已经打开第 1 行，互连和命令端口都没有其他竞争。下表的两个 B 地址分别用于独立的运行。A 在第 2 周期发 `RD`。取到首批数据的延迟是 4 周期，每个突发占 4 周期，同组列读间隔取 6 周期。这些数字是教学题设，具体器件的时序参数要查相应配置。

| 请求 | 地址 | bank | 组 | 最早的 `RD` | 数据总线占用 |
| --- | --- | ---: | ---: | ---: | --- |
| A，固定先发 | `0x1600` | 3 | 1 | 2 | `[6, 10)` |
| B，和 A 同组 | `0x1200` | 1 | 1 | 8 | `[12, 16)` |
| B，和 A 异组 | `0x1400` | 2 | 0 | 6 | `[10, 14)` |

从总线看，A 占用到第 10 周期，B 最早可在第 6 周期发 `RD`，这样它的数据将从第 10 周期开始。异组没有更晚的限制，结果就是第 6 周期。同组则要求 B 的 `RD` 至少等到 `2 + 6 = 8`，因此数据总线在 `[10, 12)` 之间空了两拍。这里的空隙来自命令间隔，与 B 的行是否打开无关。两种运行的行命中数相同，只看命中率无法解释完成时刻的差异。

下面的 C11 模型把总线的最早时刻、同组列命令的下限和请求自身的准备时刻取最大值。最后一个例子保持同组，但让 B 到第 9 周期才准备好，便可看出哪项约束最终决定发出时刻。它只演算两条已排序的读命令，省略刷新、rank 切换和读取之外的命令。

```c
#include <stdio.h>

static unsigned later(unsigned a, unsigned b)
{
    return a > b ? a : b;
}

static void read_second(unsigned bank, unsigned ready)
{
    const unsigned first_bank = 3, first_rd = 2;
    const unsigned burst = 4, read_latency = 4, same_group_gap = 6;
    const unsigned group = bank % 2;
    /* Compare future data bursts on the bus, not just consecutive RD commands. */
    const unsigned first_data_end = first_rd + read_latency + burst;
    const unsigned bus_limit = first_data_end - read_latency;
    /* Use the longer column-command gap when both banks belong to the same group. */
    const unsigned gap = group == first_bank % 2 ? same_group_gap : burst;
    const unsigned group_limit = first_rd + gap;
    /* The row, data bus and command gap must all allow the second read. */
    const unsigned rd = later(ready, later(bus_limit, group_limit));
    const unsigned data = rd + read_latency;

    printf("bank=%u group=%u ready=%u RD=%u data=[%u,%u)\n",
           bank, group, ready, rd, data, data + burst);
}

int main(void)
{
    read_second(1, 2);
    read_second(2, 2);
    read_second(1, 9);
    return 0;
}
```

```text
bank=1 group=1 ready=2 RD=8 data=[12,16)
bank=2 group=0 ready=2 RD=6 data=[10,14)
bank=1 group=1 ready=9 RD=9 data=[13,17)
```

::: details 练习｜两个候选都能命中打开行，先服务谁能填上空隙

固定 A 在第 2 周期发出。现在 `0x1200` 和 `0x1400` 都已就绪，并允许调度器选择它们的先后。如果希望紧接着 A 就有数据传输，应先发哪一个？再发另一个时，最早是第几周期？

先向组 0 的 bank 2 在第 6 周期发出 `RD`，它占用 `[10, 14)`。之后向组 1 的 bank 1 发 `RD`，与 A 的同组间隔最早到第 8 周期，但与刚发出的异组请求还要隔 4 周期，所以最早在第 10 周期发出，数据占用 `[14, 18)`。三个请求都命中打开行，调换服务顺序让这三段突发能够连续占用总线。
:::

#### 写完转读，为什么总线空着还要等

沿用一条共享数据总线，将 A 改为列写，仍在第 2 周期发命令。设写命令到首批数据延迟为 2 周期，读命令到首批数据延迟仍为 4 周期，两种突发都占 4 周期。B 所在的行到第 4 周期准备好。另设本题从写数据传完到读数据开始至少要空 3 周期，以便数据总线从控制器发送切换到 DRAM 发送。这些数字是题设。

| 要检查的约束 | 算出的时刻 |
| --- | --- |
| A 何时占用数据总线 | `[2 + 2, 2 + 2 + 4) = [4, 8)` |
| B 的读数据最早何时开始 | `8 + 3 = 11` |
| 由数据总线推回 B 的列读下限 | `11 − 4 = 7` |
| 再考虑 B 的行准备 | `max(7, 4) = 7`，故读数据占用 `[11, 15)` |

第 7 周期可以发读命令，此时写数据仍在传输。读命令经命令接口送出，四周期后读数据才开始占总线。如果改成写完即可转读，B 可在第 4 周期发命令，在第 8 周期接上写数据，最后于第 12 周期传完。

在 gem5 的 DRAM 接口里，列命令安排后会更新各 bank 的 `rdAllowedAt` 和 `wrAllowedAt`。写转读和读转写分别计算，具体下限还取决于 bank group、rank 和配置。读源码时应先看一个参数约束的是命令间隔还是数据区间，再决定它加在哪个时刻上。

::: details 练习｜把 A 的列读提前到第 0 周期

只把 A 的 `RD` 提前两周期，B 仍在第 1 周期激活。B 的最早列读和突发结束时刻分别是多少？

A 改用 `[4, 8)`。B 最早在第 4 周期满足本地行约束，若此时发 `RD`，它会从第 8 周期起使用总线，正好接在 A 后面。因此 B 在第 4 周期发列读，第 12 周期传完。
:::

### 写队列积满到什么程度，读请求要让路 {#memory-write-drain}

上一题已经指定先写后读。现在让控制器自己决定方向。读写共用一条数据总线，每次换向都可能要留出空隙。控制器可以连续安排几次同向突发，减少频繁切换。代价是另一个方向的请求可能在队列里等更久，即使它访问的行已打开。

gem5 v24.1.0.3 的 `MemCtrl` 先看接口的 `busState` 和 `busStateNext`，决定本轮从读队列还是写队列选请求，再在该方向内调度。一批操作里，`readsThisTime`、`writesThisTime` 记录已安排的读写突发数。控制器完成一次读突发的**调度**后，若写队列超过高水位，且本批读已达到最少读突发数或读队列已空，就可以把下一轮转为写。在写方向，若有读等候且本批已达到最少写突发数，就可以转回读，即使还有写留在队列。源码还检查写队列为空、低水位以及读队列为空等提前切换条件。以下只看普通 DRAM，而且两个队列都有候选时的切换。

题设写队列容量为 8 项，高水位是 4、低水位是 2。规定每批至少调度 1 个读突发或 2 个写突发才按本题的条件换向。当前方向为读，R0、R1 都已经进读队列，写队列有 5 项。各项都只含一个突发，地址互异，都能命中已打开的行，按 R0 先于 R1 的顺序挑读。计时沿用前例的列读延迟 4、列写延迟 2、突发长度 4 周期。再规定数据区间从读转写要留 2 周期，从写转读要留 3 周期，其他命令约束都能满足。

| 按序调度 | 方向的判断 | 列命令周期 | 数据总线占用 |
| --- | --- | ---: | --- |
| R0 | 本批已有 1 读，写队列 `5 > 4`，下一轮转写 | 2 | `[6, 10)` |
| W0 | 写项减到 4，本批只有 1 写，继续安排写 | 10 | `[12, 16)` |
| W1 | 写项减到 3，本批已有 2 写，R1 等候，下一轮转读 | 14 | `[16, 20)` |
| R1 | 写转读的数据间隔要求它最早从第 23 周期传数据 | 19 | `[23, 27)` |

表里是安排好的命令时刻和总线区间。控制器选择下一方向时无需等待本方向所有已排好的数据传完，新的突发只须满足总线预约和换向约束。例如 R1 的列读可在第 19 周期发出，它的数据要到第 23 周期才占总线。两条读都命中打开行，但 R1 并没有在 R0 后直接取得下一个读位置。

::: details 练习｜写队列初始恰好有四项

只把初态的写项从 5 改为 4，其余条件不变。R0 之后仍会立刻转写吗？R1 的数据何时传完？

`4 > 4` 不成立，而且 R1 仍在读队列，因此这时不切去写。R1 可在第 6 周期发列读，数据紧接 R0 占用 `[10, 14)`。与初态有 5 项的例子相比，R1 的突发早 13 周期完成。这个差值来自两次换向空隙和两条写突发。R1 的地址、行命中和读出的字节数都没变。
:::

### 一个读包跨两个存储体，要等哪一半 {#memory-split-bank-response}

把上题的 A、B 改成**同一个上层读包**拆出的两项。包从 `0x16e0` 开始，长度 64 字节。前 32 字节位于突发块 `0x16c0`，后 32 字节位于突发块 `0x1700`。按照本例的地址划分，前一块是 bank 0、row 11、列 3，后一块是 bank 1、row 11、列 0。此处包只需要两块各自的一半，但数据总线仍要传输两个完整突发。控制器按[前文的拆包规则](#memory-read-retry)保留两条读项，以及它们共同对应的原始请求。

假定仍采用上一题的时序，bank 0 的列读在第 2 周期发出，数据总线占用 `[6,10)`。bank 1 在第 1 周期激活，虽然第 4 周期已允许列读，却要等到第 6 周期才能发出，以便占用紧随其后的 `[10,14)`。

| 时间 | 发生的事 | 控制器能否回复原包 |
| ---: | --- | --- |
| 2 | 先调度 bank 0 的列读 | 不能，两部分均未完成 |
| 6 | 调度 bank 1 的列读，bank 0 的第一批数据开始传输 | 不能，第一项尚未传完 |
| 10 | 第一项传输结束，分段完成数变成 1 | 不能，还缺后 32 字节 |
| 14 | 第二项传输结束，分段完成数达到 2 | 可以安排原包的响应 |

因此，这笔上层请求等待的是两个完成时刻中较晚的一个。不能把 A 的 10 周期和 B 的 14 周期相加，因为它们从同一时刻起算，行准备和突发等待有重叠。第 14 周期也只是控制器具备回复条件的时刻。若题设再给 2 周期的固定响应延迟，且互连没有排队，调用方在第 16 周期收到完整数据。若包的最后 32 字节可以直接由待写队列满足，那么只剩 bank 0 这一笔列读，条件分别提前到第 10 和第 12 周期。

### 刷新怎样打断一次本来会命中打开行的读取 {#memory-refresh}

DRAM 存储单元需要定期刷新。以本篇使用的 gem5 v24.1.0.3 模型为例，控制器为每个 rank 跟踪刷新状态。进入普通刷新路径时，先等这个 rank 的在途工作和各 bank 的关闭条件满足，再预充电关闭打开的行，随后进入刷新。`tREFI` 描述刷新间隔，`tRFC` 则约束刷新命令发出后，还要过多久才能恢复对这个 rank 的访问。前一个参数决定维护操作出现的频率，后一个决定一次操作占用多久。

设 rank 0 的 bank 0 已打开目标行。第 100 ns，控制器为全 rank 刷新发出预充电命令。正好在第 110 ns，有一笔要读目标行的请求到达。题设无其他请求争用，预充电等待 `tRP = 14 ns`，刷新占用 `tRFC = 260 ns`，激活到列读需要 `tRCD = 14 ns`，列读到第一批数据需要 `tCL = 14 ns`。这些数值用于演算时序。

<div role="region" tabindex="0" aria-label="全 rank 刷新与一次读取的时序" style="max-width:100%; overflow-x:auto">

| 时刻 | 控制器或 DRAM 做什么 | 这笔读请求在等什么 |
| ---: | --- | --- |
| 100 ns | 预充电，关闭打开的行 | 请求还没到达 |
| 110 ns | 接收读请求 | 先等预充电，再等刷新 |
| 114 ns | 预充电约束满足，发出刷新 | 目标 rank 进入刷新时段 |
| 374 ns | 刷新结束，对目标行发 `ACT` | 还需等激活完成 |
| 388 ns | 对目标列发 `RD` | 等待数据总线上的返回 |
| 402 ns | 首批数据就绪 | 从请求到达到这一刻用了 292 ns |

</div>

另一次运行若没有这轮刷新，且目标行仍打开、列命令和数据总线都可用，控制器在 110 ns 就能发 `RD`，124 ns 取得首批数据。两次运行都只有一笔需求读取，也都只发一笔列读。发生刷新的那次多等了 278 ns，其中 4 ns 来自剩余的预充电等待，260 ns 用于刷新，另有 14 ns 用于重新打开目标行。完整请求的返回还要算后续数据和控制器响应路径。

::: details 练习｜改为访问同一通道的另一个 rank

让请求仍在第 110 ns 到达，但地址映射到 rank 1。rank 1 未在刷新且目标行已打开。能否把 rank 0 的 `tRFC` 直接加到这笔请求的延迟上？

刷新状态属于 rank 0。rank 1 的请求是否能立即发出，要另外核对共享的命令与数据总线。若这些资源也都允许，本题就可在 110 ns 发列读。知道两个请求共用通道，还需要知道它们是否落到同一个 rank。
:::

### 另一个存储体的写入怎样拖延刷新 {#memory-refresh-write}

上一题直接给出了预充电的时刻。现在让控制器自己算出它。rank 0 有两个打开的 bank，读取仍在 `110 ns` 到达 bank 0。控制器在 `100 ns` 开始准备刷新，之后暂不向这个 rank 发新的需求命令，但允许已经安排的事务完成。题设中 rank 0 已经退出任何低功耗状态，命令总线在表中所需时刻都可用。刷新之后需重新激活目标行。

在 gem5 v24.1.0.3 的 `DRAMInterface` 中，每个 bank 有 `preAllowedAt`，保存预充电的最早允许时间。发出激活后，约束至少延续到 `ACT` 加 `tRAS`，使行保持打开足够久。写入时，控制器用**写数据传输结束**加 `tWR` 更新此下限，给写入留出恢复时间。处理 rank 刷新时，状态机进入 `REF_PRE`，在有行打开的情况下取当前时刻与各 bank 的 `preAllowedAt` 中最晚的一个，在该时刻安排 `PREA`（Precharge All，关闭此 rank 的所有打开行）。等预充电完成、rank 进入可刷新状态后，才发 `REF`。这里**排空在途事务**与**达到预充电允许时刻**是两个条件：最后一批写数据下了总线，写恢复仍可能没有完成。

| 约束来自哪里 | 题设给出的事件 | 预充电的最早时刻 |
| --- | --- | ---: |
| bank 0 的激活时间 | `95 ns` 打开目标行，`tRAS = 32 ns` | `127 ns` |
| bank 1 的写恢复 | 已安排的写突发最后一批数据在 `128 ns` 结束，`tWR = 15 ns` | `143 ns` |

假定 bank 1 的其他约束都更早，读请求也尚未发出列命令。控制器至少等到 `143 ns` 才可发 `PREA`。接下来的参数沿用上一题：`tRP = 14 ns`、`tRFC = 260 ns`、`tRCD = 14 ns`、`tCL = 14 ns`。因此 `REF` 在 `157 ns` 发出，`417 ns` 刷新结束并发 `ACT`，`431 ns` 发 `RD`，`445 ns` 取得首批数据。这笔请求从 `110 ns` 起共等 `335 ns`。访问的是 bank 0，延迟却延伸到了 bank 1 的写恢复结束，因为 `PREA` 和这次 `REF` 都以整个 rank 为单位。

若 bank 1 保持打开，但这次没有在途写入，它已有的预充电约束只到 `120 ns`，则 bank 0 的 `127 ns` 成为最晚约束。其余间隔相同，首批数据提前到 `429 ns`，比有写入时早 `16 ns`。两次运行的 `tRFC` 完全一样；差别出现在刷新命令发出以前。前后两个运行都只发一条需求 `RD`，用列读数也无法看出这一段等待。

下面的 C11 模型接收各时序下限，打印两种情况。`ready_to_pre` 表示刷新路径到达关闭 bank 这一步的时刻。带写入的例子取保守的 `128 ns`，代表之前安排的写传输已经完成。模型中的 PREA 时刻仍由再晚 `15 ns` 的预充电约束决定。

```c
#include <stdio.h>

static unsigned later(unsigned a, unsigned b)
{
    return a > b ? a : b;
}

static void trace(const char *name, unsigned ready_to_pre,
                  unsigned bank0_pre_at, unsigned bank1_pre_at)
{
    const unsigned arrival = 110;
    const unsigned t_rp = 14, t_rfc = 260, t_rcd = 14, t_cl = 14;
    /* All banks must be ready before the controller can issue PREA. */
    const unsigned pre = later(ready_to_pre, later(bank0_pre_at, bank1_pre_at));
    const unsigned ref = pre + t_rp;
    /* Reopen the target row only after refresh has completed. */
    const unsigned act = ref + t_rfc;
    const unsigned rd = act + t_rcd;
    const unsigned data = rd + t_cl;

    printf("%s: PREA=%u REF=%u ACT=%u RD=%u data=%u wait=%u ns\n",
           name, pre, ref, act, rd, data, data - arrival);
}

int main(void)
{
    const unsigned bank0_pre_at = 95 + 32;
    const unsigned write_data_end = 128;
    const unsigned t_wr = 15;

    trace("with bank 1 write", write_data_end, bank0_pre_at,
          later(120, write_data_end + t_wr));
    trace("without bank 1 write", 100, bank0_pre_at, 120);
    return 0;
}
```

```text
with bank 1 write: PREA=143 REF=157 ACT=417 RD=431 data=445 wait=335 ns
without bank 1 write: PREA=127 REF=141 ACT=401 RD=415 data=429 wait=319 ns
```

::: details 练习｜如果写突发早一点结束

把 bank 1 的写数据结束时刻改为 `111 ns`，其余约束不变。预充电要等哪个 bank？首批数据在哪一时刻到达？

bank 1 的写恢复下限改成 `111 + 15 = 126 ns`，早于 bank 0 的 `127 ns`。现在由 bank 0 决定 `PREA`，所以首批数据在 `429 ns` 到达。缩短 bank 1 的写恢复下限到 `127 ns` 以下，就不会继续提前这次刷新。
:::

### 用 C 复算调度、列读与数据就绪 {#memory-model}

这个 C11 教学模型沿用同一张地址表。程序先按题设切分 `0x1650` 的读包，复算读缓冲容量，再用一个串行服务位置调度 A0、A1、B0、B1。行冲突时从选中到列读前要多等 5 周期，即 `PRE` 后两周期发 `ACT`，再等三周期发 `RD`。数据就绪比 `RD` 晚两周期。每个请求完成后才调度下一项，这是本题规则。实际控制器可以重叠不同请求的命令和数据传输。

保存为 `memory_queue.c`，用 `gcc -std=c11 -O2 -Wall -Wextra memory_queue.c -o memory_queue` 编译，再运行 `./memory_queue`。Windows 上运行 `./memory_queue.exe`。

~~~c
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>

enum { BURST_BYTES = 64, READ_LIMIT = 32 };

typedef struct {
    unsigned bank, row, column;
} Location;

typedef struct {
    const char *name;
    unsigned arrival, address;
    bool from_a;
} Read;

static Location decode(unsigned address)
{
    /* Decode this single-channel address in units of DRAM bursts. */
    unsigned burst = address / BURST_BYTES;
    return (Location){(burst >> 2) & 1u, burst >> 3, burst & 3u};
}

static unsigned split_read(unsigned address, unsigned size)
{
    unsigned count = 0;
    while (size != 0) {
        /* Stop this part at its current aligned burst boundary. */
        unsigned room = BURST_BYTES - address % BURST_BYTES;
        unsigned length = size < room ? size : room;
        printf("part %u: addr=0x%04x bytes=%u\n", ++count, address, length);
        address += length;
        size -= length;
    }
    return count;
}

static void admission(unsigned waiting, unsigned returning, unsigned needed)
{
    /* Queued bursts and bursts awaiting completion both occupy admission capacity. */
    const char *result = waiting + returning + needed <= READ_LIMIT ?
                         "accept" : "retry later";
    printf("read=%u response=%u needed=%u: %s\n", waiting, returning,
           needed, result);
}

static void schedule(const Read reads[4], bool row_first)
{
    bool done[4] = {false};
    unsigned now = 4;
    unsigned open_row = 10;
    unsigned all_time = 0, a_time = 0, a_reads = 0;
    puts(row_first ? "Row hits first" : "FIFO");

    for (unsigned remaining = 4; remaining != 0; --remaining) {
        int chosen = -1;
        unsigned best_rank = 0;
        for (int i = 0; i < 4; ++i) {
            Location location = decode(reads[i].address);
            if (location.bank != 0 || reads[i].arrival > 4)
                exit(EXIT_FAILURE);
            if (done[i])
                continue;
            /* With row-first enabled, rank open-row hits before row changes. */
            unsigned rank = row_first && location.row != open_row ? 1u : 0u;
            if (chosen < 0 || rank < best_rank ||
                (rank == best_rank && reads[i].arrival < reads[chosen].arrival)) {
                chosen = i;
                best_rank = rank;
            }
        }

        Location location = decode(reads[chosen].address);
        /* An open-row mismatch adds the PRE and ACT delays before RD. */
        unsigned rd = now + (location.row == open_row ? 0u : 5u);
        open_row = location.row;
        /* Data arrives two cycles after the column command in this model. */
        unsigned ready = rd + 2;
        printf("%s col=%u select=%u RD=%u ready=%u\n",
               reads[chosen].name, location.column, now, rd, ready);
        unsigned elapsed = ready - reads[chosen].arrival;
        all_time += elapsed;
        if (reads[chosen].from_a) {
            a_time += elapsed;
            ++a_reads;
        }
        done[chosen] = true;
        /* The model starts the next request only after this one finishes. */
        now = ready;
    }
    printf("mean arrival-to-ready: all=%.1f A=%.1f\n",
           all_time / 4.0, (double)a_time / a_reads);
}

int main(void)
{
    unsigned needed = split_read(0x1650, 64);
    admission(29, 2, needed);
    admission(28, 3, needed);
    admission(28, 2, needed);

    const Read reads[] = {
        {"A0", 0, 0x1600, true}, {"A1", 1, 0x1640, true},
        {"B0", 2, 0x1400, false}, {"B1", 3, 0x1440, false}
    };
    schedule(reads, false);
    schedule(reads, true);
}
~~~

~~~text
part 1: addr=0x1650 bytes=48
part 2: addr=0x1680 bytes=16
read=29 response=2 needed=2: retry later
read=28 response=3 needed=2: retry later
read=28 response=2 needed=2: accept
FIFO
A0 col=0 select=4 RD=9 ready=11
A1 col=1 select=11 RD=11 ready=13
B0 col=0 select=13 RD=18 ready=20
B1 col=1 select=20 RD=20 ready=22
mean arrival-to-ready: all=15.0 A=11.5
Row hits first
B0 col=0 select=4 RD=4 ready=6
B1 col=1 select=6 RD=6 ready=8
A0 col=0 select=8 RD=13 ready=15
A1 col=1 select=15 RD=15 ready=17
mean arrival-to-ready: all=10.0 A=15.5
~~~

`schedule` 每次在未完成的项中挑出一个请求。FIFO 只比较到达时刻。行命中优先先比较是否命中已打开的行，再用到达时刻打破并列。选中后，`rd` 反映准备行所耗的时间，`ready` 再加上列读之后的两周期。以 FIFO 的 A0 为例，它在第 4 周期选中，第 9 周期才发列读，第 11 周期数据就绪。若度量从入队到选中，A0 等了 4 周期。若量到列命令，同一请求则等了 9 周期。

::: details 练习：B 改读 A 所在的行

只把 B0、B1 的地址改为 `0x1680` 和 `0x16c0`，其余条件不变。四笔请求仍然访问不同的块，分别在 bank 0、row 11 的四列。一开始没有行命中，所以先选最早到达的 A0。A0 打开 row 11 后，其余三笔都命中当前行，再按到达顺序处理。四笔依次在 11、13、15、17 周期完成，两种调度在这个输入下给出相同结果。
:::

::: details 练习｜只把开始时的打开行改成 A 的行

保留 A0、A1、B0、B1 的到达时间与地址，调度仍从第 4 周期开始。只把初始打开行从 10 改成 11，采用打开行优先。本轮谁先服务，四笔读何时得到数据？

行 11 对应 A，且 A0 比 A1 先到，所以先服务 A0、A1，数据分别在第 6、8 周期就绪。第 8 周期开始服务 B0，要切到行 10，RD 推到第 13 周期，数据第 15 周期就绪。B1 随后命中该打开行，第 17 周期得到数据。A0、A1 的到达时间分别为 0、1，因此从到达到就绪分别用 6、7 周期，平均 6.5 周期。原初态下，A 的平均时间是 15.5 周期。四笔请求的数量没变，打开行初态改变了队列顺序。
:::

## 怎样分辨请求变多和请求变慢 {#memory-evidence}

同一个名称在不同对象下也可能有不同定义。`MemCtrl.readBursts` 计数控制器拆出的读项，包含由写队列满足的项。`DRAMInterface.readBursts` 计数实际在 DRAM 接口调度的读突发。以本节的 64 字节读包为例，接收时 `MemCtrl.readReqs` 增加 1，`MemCtrl.readBursts` 增加 2。若两个部分都需要读 DRAM，之后 `DRAMInterface.readBursts` 增加 2。改成其中一段被待写项完整覆盖，则实际读 DRAM 的只有另一段，后一个计数只增加 1。

`DRAMInterface.avgQLat` 从读项入队算到列命令，准备行所花的时间也在区间里。`avgMemAccLat` 从入队算到突发数据就绪。这两个平均数都按实际调度的 DRAM 读突发计算。代入题设里的 A0 和 A1，FIFO 下入队到列命令分别为 `9 - 0 = 9` 和 `11 - 1 = 10` 周期。行命中优先时分别为 `13 - 0 = 13` 和 `15 - 1 = 14` 周期。

用同一组时间戳还可以算出两个不同口径的平均值。下表的延迟均为数据就绪时刻减去该请求的入队时刻，单位为周期。四项的顺序固定为 A0、A1、B0、B1。

| 调度规则 | 四笔请求各自的延迟 | 四笔的平均值 | 仅 A 的平均值 |
| --- | --- | ---: | ---: |
| FIFO | 11、12、18、19 | 15 | 11.5 |
| 行命中优先 | 15、16、4、5 | 10 | 15.5 |

行命中优先提前完成了 B 的两笔读取，全通道每笔平均少等 5 周期，A 却平均多等 4 周期。C 程序用 `from_a` 保存请求来源，并分别累加两个分子。观察 A 时，分母是 A 的两笔已完成请求。在真实测量里，应将开头和结尾的在途请求一并交代清楚，否则同一段时间内的接收计数和完成计数可能并不对应同一批请求。

这张表以突发就绪为终点。若上游请求被拆成前面例题的两段，第一段在第 20 周期就绪、第二段在第 25 周期就绪，原包最早要到第 25 周期才齐备。只把第一段提前到第 16 周期，突发平均就绪时刻从 22.5 变成 20.5，原包齐备时刻仍为 25。核对 LLC 看到的读响应时，要按原包把各段重新合起来，再计入控制器响应延迟和回程。

再给回程加入一组明确的教学条件。两段仍分别在第 20、25 周期就绪，全部齐备后控制器经过 2 周期准备响应，响应在第 27 周期到达共享返回端口。端口此时正被另一笔响应占用到第 30 周期，本响应从第 30 周期开始传输，占用 3 周期；假设回程互连随后不再排队，调用方在第 33 周期收到它。由此可把第 25 至 33 周期拆成准备 2 周期、端口等待 3 周期和传输 3 周期。各段能否这样相加取决于题设是否允许重叠，本例明确规定它们依次发生。

如果仅将第一段提前到第 16 周期，第二段、端口占用和其他时刻都不变，调用方仍在第 33 周期收到响应。如果第二段也提前到第 21 周期，响应在第 23 周期到达端口，按题设此时端口空闲，传输到第 26 周期结束。较早的数据就绪使它赶上另一笔响应占用端口之前的空档，因此调用方完成时刻从 33 提前到 26，而不是只提前 4 周期。分析真实系统时需要同时取得各阶段的时刻，不能仅凭平均 DRAM 延迟推断回程队列的变化。

假设一个公开数组求和程序，单独运行和并行运行时，都观察到近似相同的 LLC 需求读未命中次数。但并行运行时平均内存读完成时长与批处理耗时都上升。这样的观察与服务竞争相符，仍要核对延迟是从哪一级开始计的，两组请求是否去了同一内存节点，以及调度和核心频率有没有变化。

再做一组独立对照。把并行负载从大量访存改为主要做寄存器运算，同时保持求和程序与比较的时间窗口。若求和程序的下级请求数近似相同，且额外等待随着下级流量消失，服务端竞争的解释更有支持。不同处理器能提供的队列深度、请求来源或时延事件不同，可结合[计时和计数器一节](./microarch-04a-measurement.md)选择计数口径。

::: details 练习：只让 B 发一笔请求
去掉 B1、B2，B0 的到达时刻不变，仍占用四个周期。重新计算 A 的两笔完成时刻和排队时间。

B0 在 `[0, 4)`。A0 到达时还需等一周期，随后在 `[4, 8)` 完成服务。A1 在 10 到达时接口已经空出，于 14 完成。排队时间分别为 1 和 0。B 的工作虽仍存在，第二笔 A 请求已经看不到它带来的排队。
:::

## 参考文献

- [AMD Versal PG313，读时 ECC 修复与后台巡检](https://docs.amd.com/r/en-US/pg313-network-on-chip/ECC-Scrubbing)
- AMD 7 Series 内存控制器 UG586。[ECC 数据路径](https://docs.amd.com/r/en-US/ug586_7Series_MIS/Error-Correcting-Code) · [部分写的队列、合并与调度](https://docs.amd.com/r/en-US/ug586_7Series_MIS/Read-Modify-Write)

- [gem5 v24.1.0.3 通道地址范围的交织配置](https://github.com/gem5/gem5/blob/v24.1.0.3/src/python/gem5/components/memory/memory.py#L135-L158) · [控制器内的本地地址与 DRAM 解码](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/dram_interface.cc#L770-L846)
- [gem5 v24.1.0.3 的 bank group 编号](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/dram_interface.cc#L1044-L1061) · [列命令后的同组与异组时间约束](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/dram_interface.cc#L392-L443)

- [gem5 v24.1.0.3 的列命令下限、突发完成和总线方向切换](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/dram_interface.cc#L361-L437)

- [Maryam Babaie，gem5 Bootcamp 课程讲义，第 10 页内存控制器框图](https://github.com/gem5bootcamp/gem5-bootcamp-env/blob/51590ae00b0e451c9b6a8854addbb94128ab4cac/assets/slides/extra-KVM-with-m5-and-Memory-System.pdf#page=10) · [CC BY 4.0 许可](https://github.com/gem5bootcamp/gem5-bootcamp-env/blob/51590ae00b0e451c9b6a8854addbb94128ab4cac/LICENSE) · 本文裁出原图并以灰度显示。
- [gem5 MemCtrl 实现，读取与写入队列及调度参数](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/MemCtrl.py)
- [gem5 MemCtrl 调度与请求处理实现](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/mem_ctrl.cc)
- [gem5 v24.1.0.3 的读转写条件](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/mem_ctrl.cc#L1034-L1055) · [写转读条件](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/mem_ctrl.cc#L1116-L1136)
- [gem5 MemCtrl 的读项完成与重试通知](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/mem_ctrl.cc#L451-L513)
- [gem5 MemCtrl 的写队列覆盖检查与分段完成计数](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/mem_ctrl.cc#L176-L278)
- [gem5 MemPacket 的字段](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/mem_ctrl.hh#L98)
- [gem5 DRAMInterface 的行状态、FR-FCFS 和突发统计](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/dram_interface.cc#L60)
- [gem5 v24.1.0.3 的 rank 刷新状态机](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/dram_interface.cc#L1160)
- [gem5 v24.1.0.3 的激活约束](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/dram_interface.cc#L214) · [写数据完成后的预充电约束](https://github.com/gem5/gem5/blob/v24.1.0.3/src/mem/dram_interface.cc#L484)
- [Intel 对内存带宽分配与监测的说明](https://www.intel.com/content/www/us/en/developer/articles/technical/introduction-to-memory-bandwidth-allocation.html)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>上一篇</small><strong>不同的数据为什么会在末级缓存里互相挤掉</strong></span>](./microarch-06a-shared-cache.md){.article-nav-card .article-nav-prev rel=prev}

[<span class="article-nav-text"><small>下一篇</small><strong>划分末级缓存的路能隔离什么</strong></span>](./microarch-06c-cat.md){.article-nav-card .article-nav-next rel=next}

</nav>
