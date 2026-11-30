---
title: 处理器怎样用页表和 TLB 翻译地址
description: 沿同一条 RISC-V 加载手算 Sv39 三级页表、TLB 命中和权限检查，再用双核例题说明页表更新与远端 TLB 同步。
date: '2026-11-25'
tags: [微架构安全, 地址翻译, TLB, 页表, RISC-V]
book: microarch-00-intro
---

程序执行一条 RISC-V 的 `lw a0, 0(a1)`。令 `a1 = 0x404035e8`，这条指令要在当前地址空间中读四个字节。对程序可见的是这个虚拟地址。存储系统还需要目标物理地址和访问许可，才能决定从哪里取数据。下面使用 Sv39 把这一步算完，随后重复同一条加载，观察结果怎样被缓存，以及页表更新后怎样让新翻译生效。

例题为 RISC-V U 模式的单阶段翻译，数据按小端解释。地址、表项内容和读到的值由题设给定。字段和权限依据 RISC-V 特权规范 v20250508，硬件接口以公开的 CVA6 MMU 为例。先修知识是[缓存怎样用地址选组和行内字节](./microarch-01b-cache-mapping.md#cache-address)。

[[toc]]

## 加载单元向 MMU 交出什么 {#sv39-interface}

**MMU**（Memory Management Unit，内存管理单元）连接取指和访存路径。图 1 中，LSU（Load/Store Unit，加载与存储单元）送入虚拟地址、读取或写入的类型及特权状态。控制寄存器端提供根表的物理页号、地址空间标识及权限相关配置。数据侧的 MMU 结果包括是否命中 DTLB、翻译后的物理地址、有效状态和异常信息。读图时先沿左侧的 `lsu_vaddr_i`、`satp_ppn_i`，再找到右侧的 `lsu_paddr_o` 和 `lsu_exception_o`。

<figure class="lesson-figure" style="max-width: 797px">
<a href="/microarch/cva6-mmu-interface.png"><img src="/microarch/cva6-mmu-interface.png" alt="CVA6 MMU 接口图，加载和存储单元提供地址与操作类型，CSR 提供页表信息，MMU 返回物理地址或异常并可请求数据缓存读取页表" width="797" height="422" loading="lazy" decoding="async"></a>
<figcaption>图 1　CVA6 的 MMU 接口。左侧为输入，右侧为输出。点击查看大图。</figcaption>
</figure>

MMU 内部的 **TLB**（Translation Lookaside Buffer，翻译后备缓冲）保存已有的翻译。取指路径可查 ITLB，数据访问可查 DTLB，另可配置共享 TLB。需要重新查页表时，由 **PTW**（Page Table Walker，页表遍历器）根据根表和虚拟页号发出读表请求。在 CVA6 的设计文档中，PTW 的读取走数据缓存侧接口。一次原始加载由此可能带出额外的物理访存，用来读取页表项。它们与最后那笔程序数据的读取具有不同地址。

## 从 64 位虚拟地址拆出三个索引 {#sv39-address}

在 Sv39 中，普通页长 4 KiB，即 4096 字节。低 12 位决定页内偏移，另外三个 9 位字段是虚拟页号 **VPN** 的三段。64 位虚拟地址的位 63 至 39 必须与位 38 相同，否则不能按合法的 Sv39 地址继续翻译。这条加载地址的位 38 和更高位均为 0。

<figure class="lesson-figure">
<a href="/microarch/sv39-virtual-address.png"><img src="/microarch/sv39-virtual-address.png" alt="Sv39 虚拟地址低 39 位的段落，三个 9 位 VPN 索引和一个 12 位页内偏移" width="820" height="87" loading="lazy" decoding="async"></a>
<figcaption>图 2　Sv39 虚拟地址字段。上排是位编号，下排是字段宽度。</figcaption>
</figure>

<div role="region" aria-label="Sv39 虚拟地址字段" style="max-width:100%; overflow-x:auto">

| 字段 | 位范围 | 对 `0x404035e8` 的值 |
| --- | --- | ---: |
| VPN[2] | 38–30 | 1 |
| VPN[1] | 29–21 | 2 |
| VPN[0] | 20–12 | 3 |
| 页内偏移 | 11–0 | `0x5e8` |

</div>

先取低 12 位得到 `0x5e8`。除去它，再从低到高每次取 9 位，依次得到 3、2、1。普通页映射只替换页号。哪怕新的物理页与原物理页相距很远，仍要在新页中取同一个偏移。

## 三级页表怎样给出物理页号 {#sv39-walk}

每级页表有 512 项，一项 **PTE**（Page Table Entry，页表项）占 8 字节，一整张表恰好占 4 KiB。当前表的物理基址加上该级索引乘 8，就是要读的表项地址。根表由监管者寄存器 `satp` 指定。在 RV64 的 Sv39 模式下，`MODE = 8`，`ASID` 用于区分地址空间，`PPN` 给出根表的物理页号。本例的 `ASID = 7`，根表 PPN 为 `0x90`，因而从 `0x90000` 开始。物理表项里再给出下一级的 PPN。有了这些物理地址，遍历就无需为自己读取的 PTE 递归做同一套虚拟翻译。

<div role="region" aria-label="三级页表的查表结果" style="max-width:100%; overflow-x:auto">

| 级别 | PTE 地址 | PTE 内容 | 查表结果 |
| --- | --- | --- | --- |
| 2 | `0x90008` | `0x25001` | 下一级 PPN `0x94` |
| 1 | `0x94010` | `0x26001` | 下一级 PPN `0x98` |
| 0 | `0x98018` | `0x48c53` | 叶子 PPN `0x123` |

</div>

根表基址是 `0x90000`，用索引 1 得到 `0x90000 + 1 × 8 = 0x90008`。第一项只置 V，下一级表的基址是 `0x94000`，用索引 2 得到 `0x94000 + 2 × 8 = 0x94010`。第二项也只置 V。末级表基址是 `0x98000`，用索引 3 得到 `0x98000 + 3 × 8 = 0x98018`。

结合位域读一项。PTE 的位 53 至 10 是 44 位 PPN，位 9 至 8 的 RSW 留给监管者软件。位 7 至 0 依次是 D、A、G、U、X、W、R、V。本例未启用使用高位保留字段的扩展，高位清零。V 为 0 或 R 为 0 而 W 为 1 时，本例按页错误处理。有效的项若 R 或 X 置位，就是给出映射的**叶子项**。R、W、X 都为 0 时，用 PPN 进入下一级。普通非叶子项的 U、A、D 位保留，软件应清零。若已到第 0 级却还是指针，遍历也会失败。

`0x98018` 是**存放叶子项的地址**。从此处读到 `0x48c53`，右移 10 位得到 `0x123`，低位 `0x53` 表示 V、R、U、A 均置位。页起点 `0x123000` 加上偏移 `0x5e8`，得到数据的物理地址 **`0x1235e8`**。若行长为 64 字节，[数据缓存](./microarch-01b-cache-mapping.md#cache-lookup)要找到的行起点是 `0x1235c0`，再读偏移 `0x28` 至 `0x2b`。题设给该位置的四字节为 `25 00 00 00`，加载得到 37。

## 哪些条件会使同一地址报错 {#sv39-permissions}

用同一个叶子试三种变化。第一种把加载改为存储，W 为 0，会产生 Store/AMO page fault。第二种只把 U 清零，U 模式的加载也会产生页错误，即使物理页号和值都没改。第三种保留页权限，却遇到物理内存保护（PMP）或物理地址区域属性（PMA）的拒绝，可能得到访问错误。读异常记录时，要分清是虚拟地址翻译的权限，还是物理访问本身不允许。若程序在一个可读页中只分配了长度较小的数组，页的 R、U 位仍覆盖整页，具体数组边界需要由程序处理。

解释 R、W、X 时，先要判断表项编码是否有效。Sv39 规定 `R=0、W=1` 的组合保留，不能把它当作一个普通的“只写页”。例如，将主例叶子的第 1 至第 3 位改为 `R=0、W=1、X=0`，即使 V 仍为 1，页表遍历也会因该组合报页错误。这个检查先于把表项用作可访问叶子；MXR 也不能把保留编码变成合法映射。

相反，`R=0、W=0、X=0` 在 V 有效且其他字段符合要求时表示指向下一级页表的非叶子项，不直接给原加载提供目标物理页。如果这样的项出现在最低级，遍历已无下一级可继续，原访问发生页错误。这里的页错误来自翻译规则；若读取该项的物理地址本身被 PMP 或 PMA 拒绝，则沿下面的访问错误路径判断。

### 页表项本身读不到，会报告哪一种异常 {#sv39-walk-access-fault}

沿用虚拟地址 `0x404035e8`。假定 TLB 中没有可用的翻译，页表遍历器也没有可用的中间结果，因此需要重新读取三项 PTE。第 2 级和第 1 级先后读出 `0x25001` 与 `0x26001`，最后尝试从物理地址 `0x98018` 读取叶子。此时核心还没有向 `0x1235e8` 发出这笔数据访问。

页表遍历器发出的 PTE 读取也是物理访问。物理内存属性（PMA）描述所在区域支持的访问，物理内存保护（PMP）可进一步限制对物理范围的访问。若检查阻止读取 `0x98018`，遍历在取得叶子之前就停止。若读取成功，但叶子无效或不允许原指令的访问，则在解释页表项时产生页错误。

| 原指令与题设 | 失败发生在哪里 | RISC-V 交付的异常 |
| --- | --- | --- |
| 加载，PMP 阻止读取叶子 PTE | 读取物理地址 `0x98018` | 加载访问错误，原因码 5 |
| 加载，PTE 可读，但其中的 V 为 0 | 检查已读回的叶子 | 加载页错误，原因码 13 |
| 存储，PMP 同样阻止读取叶子 PTE | 仍是一次对 `0x98018` 的隐式读取 | 存储访问错误，原因码 7 |
| 存储，PTE 可读，V 为 1 但 W 为 0 | 检查叶子的写权限 | 存储页错误，原因码 15 |

第三行的页表操作虽然是读，异常仍按触发遍历的原指令分类。系统收到的是这条存储指令的访问错误。若陷阱进入 S 模式，并且平台为该异常提供故障虚拟地址，`stval` 记录原指令访问的 `0x404035e8`。表中用于解释失败位置的物理 PTE 地址 `0x98018` 不会因此出现在 `stval` 中。[乱序执行一篇](./microarch-03-execution.md#ooo-oldest-exception)把这个寄存器同保存指令位置的 `sepc` 放在同一个例题里。

::: details 练习｜PTE 可读，但硬件不能写 A 位

使用由硬件更新 A、D 位的模式。叶子为 `0x48c13`，其中 A 为 0。假定原加载的页权限检查通过，PMP 允许读叶子，却禁止硬件写回新的 A 位。最终交付什么异常？

地址翻译需要先更新 A。写回 PTE 被拒绝，规范仍按原指令类型报告加载访问错误。若改为由软件处理 A、D 位的 Svade 模式，同一个 A 为 0 的叶子会先触发加载页错误。

:::

### 物理地址怎样匹配一条 PMP 规则 {#sv39-pmp-tor}

前一题直接给出了 PMP 的判定结果。现在把规则本身也写出来，仍用 `lw a0, 0(a1)` 访问 `0x404035e8`。同一条加载会产生三笔用于翻译的 PTE 读取，取得有效映射后，才会读取 `0x1235e8` 处的四个字节。PMP 检查的输入是每一笔物理访问的地址、大小、种类和有效特权级。PTE 读取的有效特权级是 S，最后一笔显式加载在本例是 U。两种访问都受 PMP 检查。

每个 hart 的 PMP 项由一份 `pmpaddr` 地址和一个配置字节组成。配置字节的 A 字段选地址匹配方式，R、W、X 位分别允许读、写和取指，L 位可锁定配置。下表用基本 PMP 的 TOR（Top of Range，上界匹配）方式。第 `i` 项的下界来自上一项的 `pmpaddr`，上界来自本项。两者均左移两位还原物理字节地址，区间含下界、不含上界。第 0 项的下界固定为 0。题设机器支持这些边界，且各访问的 PMA 检查均通过。

| 项号 | `pmpaddr` | 覆盖的物理字节地址 | 配置字节 | 与本例有关的访问 |
| --- | --- | --- | --- | --- |
| 0 | `0x26000` | `[0, 0x98000)` | `0x09`，TOR、可读 | 根表 `0x90008`，中间表 `0x94010` |
| 1 | `0x26400` | `[0x98000, 0x99000)` | `0x08`，TOR、不可读 | 叶子 PTE `0x98018` |
| 2 | `0x49000` | `[0x99000, 0x124000)` | `0x09`，TOR、可读 | 翻译后的加载目标 `0x1235e8` |

`0x08` 中的位 4:3 为 `01`，表示 TOR。`0x09` 另置位 0，表示还允许读。在 RV64 的 `pmpcfg0` 中，本例三项占低三个字节，从低到高分别是 `09`、`08`、`09`。题设的寄存器值只用于这次访存推导，表中没有安排程序所在区域的取指权限。

判定一次访问时，先按项号找第一条与该访问任一字节相交的规则，再检查该项是否覆盖访问的全部字节，最后检查权限。若第一条相交的规则只覆盖部分字节，访问失败，硬件不会将两项的权限拼接起来。主例的第三笔 PTE 读取覆盖 `0x98018` 至 `0x9801f`，完整落在第 1 项，但该项的 R 位为 0。因此原加载报加载访问错误（原因码 5）。第 2 项虽然允许读目标数据，这次遍历根本没有得到叶子项来生成那笔数据访问。

::: details 练习｜开放页表读取，禁止目标数据读取

把第 1 项设为 `0x09`、第 2 项设为 `0x08`。假设修改已同步，仍从没有可复用翻译和遍历结果的状态开始。哪几笔读取会通过？异常原因码会变吗？

三笔 PTE 读取都通过。叶子的 R、U、A 位也允许这条加载，翻译得到 `0x1235e8`。但目标的四个字节完整落入第 2 项，被其 R 位拒绝。仍是原因码 5，这一次失败在最终物理访问。即使后来用已有的翻译跳过 PTE 读取，目标访问仍须满足 PMP 规则。
:::

这里的两组配置分别从已同步的状态推导。在实现了分页的普通 RV64 系统上，M 模式修改 PMP CSR 后要执行 `SFENCE.VMA x0, x0`，同步可能缓存的翻译信息与 PMP 状态。后文[页表同步一节](#sv39-fence)讨论的是另一类修改，即页表内存中的映射变了，先前取得的翻译却可能仍被复用。

#### 两个区域都允许读，横跨边界为何仍会失败 {#sv39-pmp-priority}

前一题的三项 TOR 相邻。PMP 还允许以大小对齐的区域彼此重叠，便于用一条规则给出大范围权限，再用更高优先级的规则单独约束其中一部分。这里保留翻译后的数据地址 `0x1235e8`，单独复算最终物理访问的 PMP 检查。假设硬件的 PMP 粒度为四字节，页表遍历、页权限和 PMA 检查都已通过。以下两项只讨论该数据页内的访问。

| 项号 | 匹配方式 | `pmpaddr` | 对应字节范围 | 权限 |
| --- | --- | --- | --- | --- |
| 0 | NA4，四字节自然对齐 | `0x48d7b` | `[0x1235ec, 0x1235f0)` | 可读 |
| 1 | NAPOT，大小为二的幂且按大小对齐 | `0x48d7b` | `[0x1235e0, 0x123600)` | 可读 |

两个地址寄存器恰好相同，配置字节的 A 字段决定怎样解释这个值。NA4 把寄存器左移两位得到 `0x1235ec`，区域长度固定为 4。NAPOT 先看编码低位。`0x48d7b` 末尾有两个连续的 1，表示 32 字节。清掉这两个 1，再左移两位得到基址 `0x1235e0`。把长度加到基址，得到上界 `0x123600`。如果平台的 PMP 粒度大于四字节，这组配置中的 NA4 就不可选。

匹配逻辑可以按三步理解。地址比较器找出哪些区域与本次访存字节相交。优先选择逻辑从中取项号最小的一项。只有这一项同时覆盖全部字节、允许请求的访问类型，该笔访问才能通过。例如，把同一个自然对齐地址 `0x1235e8` 的四字节加载换成 RV64 的八字节加载，并假定它对应一次八字节的 PMP 检查，结果如下。

| 最终物理访问 | 第一条相交项 | 检查结果 |
| --- | --- | --- |
| 读 `[0x1235e8, 0x1235ec)` | 项 1 | 全部字节在项 1 内，允许 |
| 读 `[0x1235ec, 0x1235f0)` | 项 0 | 全部字节在项 0 内，允许 |
| 读 `[0x1235e8, 0x1235f0)` | 项 0 | 项 0 只覆盖后四字节，拒绝，原加载报访问错误 |

第三行的首地址不在项 0 里，但后四字节在里面，足以让它成为第一条相交项。检查到覆盖不全就结束，不能再用项 1 补齐。这里推导的是**一笔物理访问**的结果。若某条指令在具体实现中分解为多笔物理访问，就要对每笔访问分别应用这条规则。

下面的 C11 教学模型接收已经解码的范围，从表首开始查找。调用者固定为 U 模式加载。若没有任何区域相交，模型按已实现 PMP 时的 U 模式规则拒绝访问。

```c
#include <stdbool.h>
#include <stdio.h>

struct Region {
    unsigned lo;
    unsigned hi;
    bool readable;
};

static void check_read(unsigned addr, unsigned width)
{
    const struct Region regions[] = {
        { 0x1235ec, 0x1235f0, true },
        { 0x1235e0, 0x123600, true }
    };
    unsigned end = addr + width;

    for (unsigned i = 0; i < sizeof regions / sizeof regions[0]; ++i) {
        const struct Region *entry = &regions[i];
        if (addr >= entry->hi || end <= entry->lo)
            continue;

        bool covered = entry->lo <= addr && end <= entry->hi;
        printf("0x%x + %u: entry %u, %s\n", addr, width, i,
               covered && entry->readable ? "allow" : "deny");
        return;
    }
    printf("0x%x + %u: no match, deny\n", addr, width);
}

int main(void)
{
    check_read(0x1235e8, 4);
    check_read(0x1235ec, 4);
    check_read(0x1235e8, 8);
    return 0;
}
```

```text
0x1235e8 + 4: entry 1, allow
0x1235ec + 4: entry 0, allow
0x1235e8 + 8: entry 0, deny
```

::: details 练习｜把大范围规则移到表首

只交换表中两项的顺序，地址和权限保持原值。八字节访问会怎样？此时单独读取后四字节会匹配哪一项？

两次检查都先匹配变为项 0 的大范围规则。它覆盖这两笔访问的全部字节，因此都允许。小范围规则虽仍然存在，它落在更靠前的区域内，在这两次检查中都没有机会参与判定。
:::

### 监管者怎样读取用户页 {#sv39-sum-mxr}

沿用虚拟地址 `0x404035e8` 和叶子 PTE `0x48c53`。用户程序可以在 U 模式执行 `lw a0, 0(a1)`，其中 `a1` 保存该虚拟地址。现在设操作系统在 S 模式下使用同一套页表执行同样的加载，例如在处理系统调用时复制一个用户提供的整数。PTE 里的 `R = 1` 已经允许读，但 `U = 1` 还要求按当前特权级判断能否访问用户页。

S 模式的状态寄存器 `sstatus` 提供两项控制。第 18 位 SUM 控制 S 模式的**加载与存储**能否通过用户页的 U 位检查。第 19 位 MXR 改变**数据加载**对 R、X 两位的解释。MXR 为 0 时加载需要 R；MXR 为 1 时，R 或 X 有一位满足即可。SUM 允许访问用户页以后，加载和存储仍需满足各自的页权限。取指需要 X，且 S 模式取指始终要求 U 为 0。

把主例的 R 清零、X 置一，得到 `0x48c59`。物理页号仍为 `0x123`，映射也仍属于用户页。下表假定指令和数据地址均按要求对齐，页表已同步，物理保护检查通过，各尝试独立进行。

| 叶子 PTE | 访问 | SUM | MXR | 该次访问的结果 |
| --- | --- | ---: | ---: | --- |
| `0x48c53`，R、U 置位 | S 模式执行 `lw` | 0 | 0 | 加载页错误，U 位检查未通过 |
| `0x48c53`，R、U 置位 | S 模式执行 `lw` | 1 | 0 | 允许，从 `0x1235e8` 取得 37 |
| `0x48c59`，X、U 置位 | S 模式执行 `lw` | 1 | 0 | 加载页错误，R 为 0 |
| `0x48c59`，X、U 置位 | S 模式执行 `lw` | 1 | 1 | 允许，X 满足数据加载的权限检查 |
| `0x48c59`，X、U 置位 | S 模式执行 `sw` | 1 | 1 | 存储页错误，W 为 0 |
| `0x48c59`，X、U 置位 | S 模式从该地址取指 | 1 | 1 | 指令页错误，S 模式不能从用户页取指 |
| `0x48c59`，X、U 置位 | U 模式从该地址取指 | 0 | 0 | 取指通过页权限检查 |

最后一行只判断能否取到指令字节。取到的字节是否为合法指令，要由后续译码判断。规范还要求 SUM 和 MXR 的更改立即影响后续访问，无需为这两位执行 `SFENCE.VMA`。所以即使前一次 S 模式加载已命中 TLB，随后清掉 SUM，再对同一个地址加载也要报告页错误。可以把 [TLB 表项](#sv39-tlb)里的 U、R、W、X 理解为映射提供的权限输入，当前特权级和状态寄存器提供本次访问的另一组输入。

::: details 练习｜只改变页的归属

将 `0x48c59` 的 U 位清零得到 `0x48c49`，其余 PTE 位保持不变。设 SUM 为 0、MXR 为 1，分别判断 S 模式加载、S 模式取指、U 模式取指。

S 模式加载通过，U 为 0 使用户页限制不适用，MXR 为 1 使 X 满足加载权限。S 模式取指也通过页权限检查，因 X 为 1 且 U 为 0。U 模式取指会报指令页错误，因为该映射已经不允许 U 模式访问。

:::

### 同一页的 A、D 位怎样变化 {#sv39-ad-bits}

A、D 分别表示已访问和已写。主例 A 已置位，读操作无需修改表项。若 A 为 0，或者写请求发现 D 为 0，体系结构允许按所采用的机制处理。使用 Svade 机制时会产生页错误，由软件处理。采用硬件更新机制时，处理器依规定更新 PTE。硬件更新方案允许 A 因投机访问而提前更新，即使该次访问最终没有成为架构上的访存。显式存储引起的 D 位更新必须是非投机的，并由本 hart 按程序顺序观察。因此看见 A 置位，不能倒推出某条加载一定已经退休。

沿用叶子 PTE 地址 `0x98018` 和物理页号 `0x123`，本题先按字节拆开权限位。A 是第 6 位，对应 `0x40`；D 是第 7 位，对应 `0x80`。题设的叶子为 U 模式可访问，并假定其他权限和物理访问检查都通过。

| 操作及叶子初值 | 已置位的低位字段 | 采用 Svade 时 | 采用硬件更新时 |
| --- | --- | --- | --- |
| U 模式读，`0x48c13` | V、R、U；A 为 0 | 产生加载页错误，软件处理后可重试 | 按规定更新 A，再继续处理访问 |
| U 模式读，`0x48c53` | V、R、U、A | 无需因 A 位报错 | 无需因 A 位修改 PTE |
| U 模式写，`0x48c57` | V、R、W、U、A；D 为 0 | 产生存储页错误，软件处理后可重试 | 按规定更新 D，再继续处理访问 |

第三行将 W 置位，因此低位从 `0x53` 变成 `0x57`。如果仍使用主例的 `0x48c53` 执行存储，W 为 0，访问先受写权限限制，不能把它当成仅由 D 为 0 导致的问题。硬件更新方案中，PTE 的更新遵循规范要求的原子性和检查规则，不能把表格简化成普通软件对旧值任意写回。

::: details 练习｜只清除 D 位

将可写叶子设为 `0x48cd7`，再清除 D 位。PTE 变成多少？U 模式读取是否因为 D 为 0 而需要更新 D？

`0x48cd7 & ~0x80 = 0x48c57`。读取检查 A，题设中 A 已置位，D 为 0 不要求这次读更新 D。后续存储则要按所用 A/D 机制处理 D 位。
:::

#### 遍历器要置 A 位时，页表项刚好被改了怎么办 {#sv39-ad-atomic-update}

沿用叶子地址 `0x98018`。设这里的 PTE 最初是 `0x48c13`，把虚拟页映到 PPN `0x123`，允许 U 模式读，A 为 0。硬件采用 A/D 位更新机制，页表内存允许相应的物理访问。hart 0 的遍历器读取并检查了该项，准备置 A。此时 hart 1 上的内核把同一个叶子改成 `0x115813`，将它映到 PPN `0x456`，其余字段原样保留。

若遍历器直接把从旧值算得的 `0x48c53` 写回，就会把内核刚写好的 PPN 覆盖掉。若只对内存中的当前值做一次不带比较的置位，又会把先前对旧项得出的权限判断用于新项。RISC-V 规定 A/D 更新必须相对于同一个 PTE 的其他访问保持原子性，并要求对当前叶子完成必要检查。规范的遍历算法用一次原子操作表达这个过程。先将已检查的 PTE 与内存中的**整项 PTE**比较，相等才设置相应位，失败则回到读取该项并重新检查。这里的比较覆盖页号、权限和其他字段。

| 这一步处理什么 | 遍历器保留的值 | 内存中 `0x98018` 的值 | 结果 |
| --- | --- | --- | --- |
| 第一次读叶子 | `0x48c13` | `0x48c13` | 检查通过，需要置 A |
| 另一 hart 修改映射 | `0x48c13` | `0x115813` | 旧值留在遍历器的临时状态中 |
| 尝试按旧值置 A | 期望 `0x48c13` | `0x115813` | 整项不同，本轮不写 PTE |
| 重读并检查 | `0x115813` | `0x115813` | 新项也允许读取，重新尝试置 A |
| 按新值置 A | 期望 `0x115813` | 写成 `0x115853` | PPN 保持 `0x456`，可继续生成 `0x4565e8` |

这里的原子性只把 PTE 的比较和更新连在一起。置 A 成功以后，原来那一笔数据访问仍可能尚未完成。另一个 hart 若要保证旧翻译不再被使用，还必须按后文的[页表更新与远端同步](#sv39-shootdown)处理已经取得的翻译。例题只追踪一次碰到新叶子的遍历。

以下 C11 模型用一项原子变量代表叶子 PTE，依次交付两笔写入事件。它省略上级页表与权限检查，表中的两个叶子都已给定为合法可读。C 的比较交换用来复算规范里的条件更新。

```c
#include <inttypes.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

static bool try_set_accessed(_Atomic(uint64_t) *entry, uint64_t checked)
{
    const uint64_t accessed = UINT64_C(1) << 6;
    uint64_t desired = checked | accessed;
    return atomic_compare_exchange_strong(entry, &checked, desired);
}

int main(void)
{
    _Atomic(uint64_t) leaf = UINT64_C(0x48c13);
    uint64_t checked = atomic_load(&leaf);

    atomic_store(&leaf, UINT64_C(0x115813));
    bool updated = try_set_accessed(&leaf, checked);
    printf("first update: %s, PTE=0x%" PRIx64 "\n",
           updated ? "ok" : "retry", atomic_load(&leaf));

    checked = atomic_load(&leaf);
    updated = try_set_accessed(&leaf, checked);
    uint64_t final = atomic_load(&leaf);
    const uint64_t ppn = final >> 10;  /* 本题的高位扩展字段为零 */
    printf("second update: %s, PTE=0x%" PRIx64 ", PA=0x%" PRIx64 "\n",
           updated ? "ok" : "retry", final, (ppn << 12) | UINT64_C(0x5e8));
    return 0;
}
```

```text
first update: retry, PTE=0x115813
second update: ok, PTE=0x115853, PA=0x4565e8
```

::: details 练习｜内核只撤掉写权限

让原指令改为存储，旧叶子是 `0x48c17`，W 为 1，A 和 D 都为 0。遍历器检查通过后、更新前，内核把同一物理页的叶子改成 `0x48c13`。这一笔存储在本次重新检查时会怎样？

第一次比较因 W 位不同而失败。重读以后，页号没变，但 W 已清零。权限检查先于 A/D 更新，原指令发生存储页错误，这次遍历不会把 A 或 D 写进新项。只比 PPN 会漏掉这次权限变更。
:::

### 先在中间一级遇到叶子 {#sv39-superpage}

把 `0x94010` 里的指针改成叶子，取物理基址 `0x60000000`，低位权限仍用 `0x53`。新 PTE 是 `(0x60000 << 10) | 0x53 = 0x18000053`。遍历还是先读根表的 `0x90008`，但读到 `0x94010` 就停下。原来用来选末级 PTE 的 VPN[0]，现在与低 12 位一起构成 21 位页内偏移，所以结果是 `0x60000000 + 0x35e8 = 0x600035e8`。

对同一个虚拟地址 `0x404035e8`，只改变在哪一级放叶子，就能复算三种映射。表中的 PTE 读数指从根表开始的一次完整模型遍历。

<div role="region" tabindex="0" aria-label="三种页长的翻译结果" style="max-width:100%; overflow-x:auto">

| 叶子级别 | 页长 | 最后读取的 PTE 地址 | 保留的虚拟地址低位 | 物理结果 |
| ---: | --- | --- | --- | --- |
| 0 | 4 KiB | `0x98018` | 12 位，`0x5e8` | `0x1235e8` |
| 1 | 2 MiB | `0x94010` | 21 位，`0x35e8` | `0x600035e8` |
| 2 | 1 GiB | `0x90008` | 30 位，`0x4035e8` | `0x804035e8`，基址为 `0x80000000` |

</div>

第 1 级叶子的 PPN 低 9 位必须为零，第 2 级必须有低 18 位为零。它们正好对应从原虚拟地址拿回的 VPN 位。若第 1 级仍是叶子，但物理基址改为 `0x60001000`，PPN 低位就出现了 1，遍历在此报页错误。

::: details 练习｜把同一个叶子放到根表会怎样
将有效的第 1 级叶子 `0x18000053` 原样写入根表项 `0x90008`。设 TLB 已清空，原来的加载地址还是 `0x404035e8`。页表遍历器读几项？还能得到原来的物理地址吗？

遍历器只读根表项。它看到 `R=1`，据此认出第 2 级叶子，此时必须检查 PPN 的低 18 位。`0x60000 & 0x3ffff = 0x20000`，该字段非零，说明物理基址 `0x60000000` 只满足较小页长的对齐要求，加载报页错误。把根表项的 PPN 改为 `0x80000` 后，低 18 位全零，遍历才会把原地址的低 30 位 `0x4035e8` 拼到物理基址 `0x80000000` 上，得到 `0x804035e8`。同一个 PTE 编码所覆盖的页长由它在遍历中出现的级别决定。

可在下文 C 模型的 `puts("1 GiB leaf");` 前依次插入 `h0 = (Hart){0};`、`*root_leaf = (UINT64_C(0x60000) << 10) | USER_READ;` 和 `load_word(&h0, 0, a, VA);`。插入的调用应报告 `fault misaligned superpage`。原来紧接着的 1 GiB 例题会覆盖根表项并重新演示合法情形。
:::

::: details 练习｜相邻两字节的物理地址一定相邻吗
设 `0x40403fff` 的虚拟页仍映到物理页 `0x123`，紧接着的 `0x40404000` 映到物理页 `0x565`。两个地址在物理侧分别是多少？

第一个为 `0x123fff`，第二个为 `0x565000`。虚拟地址刚跨页，物理页可能相距很远。[硬件预取](./microarch-02-prefetch.md#prefetch-queue)遇到虚拟候选跨页时，也要根据实现决定重新翻译还是丢弃候选。
:::

## TLB 命中后还要检查什么 {#sv39-tlb}

第二次访问同一个地址时，MMU 可以复用上一笔得到的翻译。图 3 展示了 CVA6 的一种实际 TLB 表项。`Tag` 一侧有 ASID、VPN、适用页级和表项有效位。`Content` 一侧有物理页号与 PTE 权限。本节先使用单阶段配置，图中的 VMID 和阶段使能字段可留到[两阶段翻译](#sv39-two-stage)再读。TLB 自己的 `VALID` 控制该槽是否有效，内容里的 `V` 是从 PTE 得到的位。

<figure class="lesson-figure" style="max-width: 819px">
<a href="/microarch/cva6-tlb-entry.png"><img src="/microarch/cva6-tlb-entry.png" alt="CVA6 TLB 表项分为匹配字段和内容字段，包括 ASID、VPN、页级、PPN 及 PTE 标志" width="819" height="414" loading="lazy" decoding="async"></a>
<figcaption>图 3　CVA6 的 TLB 表项。先从 Tag 一侧找匹配条件，再看 Content 返回什么。手机可点开看大图。</figcaption>
</figure>

对于主例的非全局 4 KiB 页，匹配键可写成 `(ASID 7, VPN 0x40403)`。命中时直接得到 PPN `0x123` 和权限字段。仍要检查这次操作是读还是写、当前特权模式是否允许，然后拼出物理地址。对 2 MiB 项，低 9 位 VPN 已成为页内偏移的一部分，比较时使用更高的页号前缀。全局标记 G 可以放在遍历路径上的项中，表示该翻译适用于所有地址空间。在支持 ASID 的实现中，普通项需要匹配 ASID，全局项按不同规则处理。

沿用第 1 级叶子，TLB 项覆盖 `0x40400000` 至 `0x405fffff`。将地址换为 `0x405ff5e8` 时，它的低 21 位变成 `0x1ff5e8`，但页号前缀仍为 `0x202`。同一个 ASID 可以复用原项，并得到 `0x601ff5e8`。再换成 `0x406005e8`，页号前缀变成 `0x203`，必须查别的项或重新遍历。下面的 C 程序将该范围之外的 PTE 留空，因此最后一次会报告无效页表项。

若同一个 hart 换到 ASID 8，地址依然是 `0x404035e8`，它可以有另一个根表并映到 `0x7775e8`。ASID 7 的表项不应用于它。另一方面，即使 DTLB 未命中，也可能由共享 TLB 或缓存的中间遍历结果提供帮助。**DTLB 未命中、完整读取三项 PTE、数据缓存未命中**分别涉及不同结构。读性能计数时，应确认计数的是哪一步。

### TLB 未命中，也可能少读几级页表 {#sv39-walk-cache}

**页表遍历缓存**（page-walk cache，也常称 paging-structure cache）保存页表层级中间的信息，供之后的地址翻译复用。它与 TLB 保存的对象不同：TLB 命中可以直接给出最终物理页号和访问权限；遍历缓存保存的是到达下一级表所需的指针，以及实现可能一并保存的权限信息。命中中间项后，PTW 仍须继续处理没有被缓存的下层，最终得到叶子映射。它不是数据缓存，也不会因为命中就直接返回程序要读取的字节。

用本节的 Sv39 例题看地址前缀。`0x404035e8` 的索引依次为 VPN[2]=1、VPN[1]=2、VPN[0]=3；把地址改成 `0x40404000` 后，索引为 1、2、4。前两级相同，叶子索引不同：

<div role="region" tabindex="0" aria-label="相邻虚拟页的遍历路径" style="max-width:100%; overflow-x:auto">

| 虚拟地址 | 根表项 | 中间表项 | 叶子表项 | 结果 |
| --- | --- | --- | --- | --- |
| `0x404035e8` | `0x90008` | `0x94010` | `0x98018` | PPN `0x123`，物理地址 `0x1235e8` |
| `0x40404000` | `0x90008` | `0x94010` | `0x98020` | PPN `0x565`，物理地址 `0x565000` |

</div>

若两次访问都没有命中 TLB，且遍历时没有可用的中间结果，每次都要读取三项 PTE。假设第一次访问留下了前两级的中间结果，第二次遍历可直接沿缓存的表指针访问 `0x98020`，只读取一项 PTE。若只保留根表的中间结果，则第二次要读 `0x94010` 和 `0x98020` 两项。这里给出的是 Sv39 上的教学模型。遍历缓存的组织和容量取决于实现。

::: details 练习｜换一个中间级索引

第一笔仍访问 `0x404035e8`，并留下根表和中间表的遍历结果。第二笔改为 `0x406045e8`，仍未命中 TLB。假定新的中间表项指向 `0x99000`，对应的末级 PTE 允许读取并指向物理页 `0x566`。这次能复用哪一级结果？还要读取哪些 PTE？

新地址的三级索引依次是 1、3、4，页内偏移是 `0x5e8`。根表索引仍为 1，可以复用它给出的 `0x94000`。中间索引已从 2 改成 3，要在这张表读取 `0x94000 + 3 × 8 = 0x94018`。这项给出新末级表 `0x99000`，因此叶子地址是 `0x99000 + 4 × 8 = 0x99020`，最终物理地址是 `0x5665e8`。本次需要读取两项 PTE，这两笔读取各自还可以命中普通缓存。
:::

Intel 手册把一种实现称为 **paging-structure caches**，并说明处理器可以选择实现其中任意一些或不实现。以 PML4E cache 为例，手册描述其条目可保存下一级表的物理地址，以及从上层 PTE 合并而来的读写、用户访问和执行禁止权限。命中后，处理器可用这些缓存信息代替重新读取对应层级的页表项。因此，遍历缓存可能同时减少 PTE 读取，并为后续权限判断提供部分条件；权限仍须按完整翻译路径和这次访问类型判断。

页表项位于物理内存，PTW 为了读取它们也会经过实现提供的存储层次。即使某一级遍历缓存未命中，对应 PTE 仍可能在普通数据缓存中；反过来，页表遍历缓存命中也不代表目标数据在缓存中。一个“TLB miss”计数、一次完整页表遍历、若干次 PTE 读取和访问 DRAM，是不同层次的事件。安全测量若声称观察到了翻译缓存状态，需要说明具体计数器或时序方法能区分哪一层，以及共享和干扰条件。

页表更新也不能只考虑最终 TLB 项。硬件可能缓存由上层页表项导出的信息，若软件改变了页表层级或权限，应按该架构规定的同步操作处理这些派生状态。Intel 手册明确要求相关失效覆盖 TLB 与 paging-structure caches；RISC-V 的 `SFENCE.VMA` 则按规范规定的地址和 ASID 范围同步该 hart 的地址翻译。具体实现内部有哪些缓存，不能从指令名或某一次测量直接推断。

### 换成大页以后，哪些读取还要遍历 {#sv39-tlb-reach}

沿用从 `0x40400000` 开始的 2 MiB 范围。现在循环读取四个地址，依次为 `0x404035e8`、`0x404045e8`、`0x404055e8`、`0x404065e8`，再按相同顺序读第二轮。设这四处的访问权限一致。为了只比较页大小，两套映射让每个读地址都指向相同的物理位置。普通页方案使用多个 4 KiB 叶子，大页方案使用一个 2 MiB 叶子。

假设有一个从空状态开始的两项全相联 DTLB，满时替换最久未用的一项，无其他翻译缓存提供最终翻译。下表用 3、4、5、6 表示四个普通页的末级槽号，用 H 表示覆盖这四个地址的大页。方括号里的顺序从最久未用到最近使用。

<div role="region" tabindex="0" aria-label="两项 TLB 在普通页和大页下的替换" style="max-width:100%; overflow-x:auto">

| 访问 | 4 KiB 映射下的结果 | 2 MiB 映射下的结果 |
| --- | --- | --- |
| 第一轮的前两次，读槽 3、4 所在页 | 两次未命中，状态由 `[]` 到 `[3, 4]` | 首次未命中，填入 `[H]`，第二次命中 |
| 第一轮的后两次，读槽 5、6 所在页 | 两次未命中，先后换出 3、4，留下 `[5, 6]` | 两次都命中 H |
| 第二轮，仍按 3、4、5、6 读取 | 四次未命中，3 和 4 回来时先挤掉了 5 和 6 | 四次都命中 H |

</div>

普通页方案共启动八次遍历，大页方案只在第一次启动遍历。后七次读的页内偏移虽然不同，但都落在 H 对应的地址范围内。这里有两种独立的收益：大页叶子出现在更高一级，能让首次遍历少读一级；大页 TLB 项还覆盖了更多地址，能避免后续遍历。即使普通页方案的中间 PTE 被缓存，仍要跟踪哪些最终翻译已经被 TLB 换出。

两项普通页翻译同时可以覆盖 8 KiB，若两项都能存放 2 MiB 翻译，则可以覆盖 4 MiB。这种按条目可覆盖地址范围计算的容量通常称为 **TLB reach**。真实处理器可能对不同页大小使用不同的槽位或级别，比较时要按可用的条目数复算。这个例题只预测遍历次数。要解释总耗时，还得检查各次遍历是否串行、PTE 从哪里返回以及数据缓存的行为。

::: details 练习｜把 DTLB 扩成四项

访问顺序不动，仅把普通页方案的 DTLB 扩成四项。第二轮还要遍历几次？

第一轮四次未命中，刚好填满四项。第二轮四次都命中，因此两轮合计只启动四次遍历。比较大页的收益时，要先核对普通页的工作集是否真的装不进现有 TLB。
:::

## 改完页表，为什么还要同步翻译 {#sv39-fence}

设管理程序将 ASID 7 的末级项从 PPN `0x123` 改成 `0x567`，读权限保持不变。若之后完整遍历，会从 `0x98018` 得到新 PPN。但旧翻译可能仍在 TLB 或其他地址翻译缓存里。有了旧项的命中，本次访问不一定重新读取那份 PTE。不同实现和时机下，旧项也可能已经被换出。软件不能用“我已经写了页表”推断下一笔访问必然按新映射进行。

RISC-V 用 **SFENCE.VMA** 对本地硬件线程（hart）同步地址翻译和页表更新。它让本 hart 已可见的页表写入，和作用域内之后的隐式页表访问有规定的顺序，并处理相关的旧翻译。两项源寄存器的选择决定范围。

<div role="region" aria-label="SFENCE.VMA 的作用域" style="max-width:100%; overflow-x:auto">

| `rs1` | `rs2` | 最小规定作用域 |
| --- | --- | --- |
| `x0` | `x0` | 所有地址空间、各级页表与翻译 |
| `x0` | 持有 ASID 的非 `x0` 寄存器 | 此 ASID 的各级翻译，排除全局映射 |
| 持有页内虚拟地址的非 `x0` 寄存器 | `x0` | 所有地址空间内覆盖该地址的叶子映射 |
| 持有页内虚拟地址的非 `x0` 寄存器 | 持有 ASID 的非 `x0` 寄存器 | 此 ASID 中覆盖该地址的非全局叶子映射 |

</div>

“寄存器是 `x0`”和“某个非 `x0` 寄存器里数值为 0”含义不同。后者作为 `rs2` 时选择 ASID 0。具体实现允许清除比表中更多的项。修改非叶子指针时要考虑整棵子树，规范建议用 `rs1 = x0`。若路径上有全局标记，处理相关映射时要用包含全局项的范围。写 `satp` 本身没有自动清掉所有翻译的保证，回收 ASID 时也要把它与旧根表关联的翻译同步掉。

### ASID 交给另一套页表时，要清掉哪些翻译 {#sv39-asid-reuse}

ASID（Address Space Identifier，地址空间标识符）由系统软件分配。设 hart 0 先运行进程 A，`satp` 选择 ASID 7 和根表 `0x90000`。A 读过虚拟地址 `0x404035e8`，DTLB 留下键为 `(7, 0x40403)`、物理页号为 `0x123` 的记录。进程 B 的根表为 `0xa0000`，同一个虚拟页映射到物理页 `0x777`。两页都可读，页内偏移都是 `0x5e8`。

| B 运行前的操作 | B 查询的键 | 读取所用的物理地址 |
| --- | --- | --- |
| 装入 B 的根表，使用独立的 ASID 8 | `(8, 0x40403)` | A 的旧项不匹配，B 使用自己的翻译 `0x7775e8` |
| 装入 B 的根表，回收 ASID 7，尚未同步 | `(7, 0x40403)` | 若命中 A 的旧项则用 `0x1235e8`。若重新遍历则得到 `0x7775e8` |
| 装入 B 的根表并回收 ASID 7，再执行 `sfence.vma x0, t0`，其中 `t0 = 7` | `(7, 0x40403)` | 旧非全局翻译已同步，使用 `0x7775e8` |

在图 3 里，ASID 和 VPN 位于匹配一侧，物理页号和权限位于返回内容一侧。根表改动会改变重新遍历的起点。如果仍命中旧项，硬件可能继续使用其中的物理页号和权限。表中第二行是规范允许出现的情况，具体实现也可能已淘汰旧项。

回收编号会改变它代表的整个地址空间，因此这里用 `rs1 = x0` 覆盖该 ASID 的各级非全局翻译。规范也允许在 `satp` 当前使用另一个 ASID 时提前同步，条件是下次装入 ASID 7 时同时装入 B 的根表。这次同步作用于当前 hart。全局映射的范围见上表。

::: details 练习｜如果只同步刚读过的那一页

设 A 的相邻虚拟页 `0x40404` 也留有一条非全局翻译。回收 ASID 7 后，如果只同步虚拟地址 `0x404035e8`，再读 `0x404045e8` 时可能使用哪一套翻译？

同步只覆盖前一页 `0x40403`，后一个地址仍可能命中 A 为 `0x40404` 留下的表项。将第一个操作数改成寄存器 `x0`，两页便都在同步范围内。
:::

### 两个 hart 各自留有旧翻译 {#sv39-shootdown}

设 hart 0 和 hart 1 正在运行同一进程的两个线程。两边的地址空间都关联到根表 `0x90000`。为方便手算，两个 hart 都使用 ASID 7。RISC-V 的 ASID 由各 hart 本地解释，因此这里的 7 是题设。系统若给同一地址空间分配了不同的本地 ASID，远端处理就须使用当地的 ASID，或采用覆盖该翻译的更广范围。

两个线程已经各读过一次 `0x404035e8`。各自的 DTLB 都缓存了 VPN `0x40403` 到 PPN `0x123` 的记录，其中带有原来的读权限。现在内核要把这页换成 PPN `0x567`。设新页对应位置已准备好数据 52，旧页在同步结束以前仍保留数据 37。页表更新从物理地址 `0x98018` 开始，把叶子项从 `0x48c53` 改成 `0x159c53`。

这里有两个存放位置。数据缓存系统处理的是物理地址 `0x98018` 上的 PTE 字节，因此新的遍历可以读到 `0x159c53`。DTLB 里保存的是先前遍历得到的页号和权限，命中时无需再次读取 `0x98018`。即使数据缓存已通过[一致性协议](./microarch-01f-coherence.md#mesi-trace)交接了最新的 PTE，另一个 hart 仍可能命中旧翻译并把请求送到 `0x1235e8`。

### 从发布页表写入到等到远端确认

RISC-V 规范给出一种软件协调方式。发起 hart 先用数据栅栏安排页表写入向其他 hart 可见，再发核间中断（Inter-Processor Interrupt，IPI）。目标 hart 在中断处理路径执行自己的 `SFENCE.VMA`，完成后回报发起者。发起者本身也可能留着旧翻译，需要在本地同步。本例在 S 模式下可令 `t0 = 0x404035e8`、`t1 = 7`，再执行 `sfence.vma t0, t1`。两个操作数把范围限定为覆盖该地址的非全局叶子映射，以及本 hart 的 ASID 7。

<div role="region" aria-label="跨核翻译同步的事件顺序" style="max-width:100%; overflow-x:auto">

| 事件完成时 | hart 0 的翻译 | hart 1 的翻译 |
| --- | --- | --- |
| 两边先各读一次 | `0x123`，读到 37 | `0x123`，读到 37 |
| 新 PTE 已可见，hart 0 完成本地同步 | 旧项失效，重查读到 52 | 可命中 `0x123`，读到 37 |
| hart 1 执行当地的 `SFENCE.VMA` | 可使用 `0x567` | 旧项失效，重查读到 52 |
| 发起者收到远端完成通知 | 可使用 `0x567` | 可使用 `0x567` |

</div>

表中第二行的两个加载可以访问完全不同的物理行。低 12 位都是 `0x5e8`，但 hart 0 重新取得页号 `0x567`，访问 `0x5675e8`。hart 1 若命中旧项，仍访问 `0x1235e8`。表里保留旧项是规范允许的一种情况。具体机器也可能提前淘汰旧项。

完成通知用于划定旧映射的使用期。发出中断只说明发起者提出了请求。若旧页准备交还给分配器，内核须先保证所有有关 hart 都处理了旧翻译，并满足旧页的其他回收条件，例如已经解除额外引用。目标集合也与「此刻在哪些核运行」不同。以前运行过该地址空间的 hart 可能仍保留翻译。只要能保证某个 hart 没有相关旧项，或它在再次使用该地址空间前必定完成同步，系统就可免去一次立即通知。

::: details 练习｜把换页改成撤销映射
将叶子 PTE 改成 0，使 V 位清零。只完成 hart 0 的同步时，两边的加载分别如何结束？hart 1 完成当地的同步之后呢？

hart 0 再查 `0x98018` 时见到 V 为 0，产生加载页错误。在远端同步之前，hart 1 若保留旧翻译，仍可能读到 37。hart 1 同步后再查页表，也会产生加载页错误。原来物理页里的 37 是否还留在某一级数据缓存，不改变这个结果。
:::

### 把普通页合成大页时，要同步整棵子树 {#sv39-promote}

回到第 1 级的 `0x94010`。作为非叶子时，它指向一张有 512 个槽的末级表，整个分支覆盖从 `0x40400000` 开始的 2 MiB。假设旧布局中，`0x404035e8` 在槽 3，翻译为 `0x1235e8`。相邻普通页中的 `0x404045e8` 在槽 4，翻译为 `0x5655e8`。现在两页都要并入基址为 `0x60000000` 的大页。

若直接把父项改成大页叶子，后来的遍历可以得到新翻译，各 hart 却可能还保留原来的 4 KiB 翻译。RISC-V 特权规范以此为例，说明同一地址可能同时匹配不同大小的旧项和新项，软件不能依赖处理器总会选中其中一项。即使只对 `0x404035e8` 做一次单地址同步，4 KiB 的旧槽 4 也未必在该操作的范围内。改动的入口覆盖整个分支，因此这里用 `rs1 = x0`，在每个相关 hart 上按该地址空间同步。题设路径均非全局，可用装有当地 ASID 的非 `x0` 寄存器作为 `rs2`。

<div role="region" tabindex="0" aria-label="普通页合并为大页的同步步骤" style="max-width:100%; overflow-x:auto">

| 阶段 | `0x94010` 的内容 | 槽 3 与槽 4 的结果 |
| --- | --- | --- |
| 改动前 | 指向末级表 `0x98000` | 分别指向 `0x1235e8`、`0x5655e8` |
| 先清 V，再完成各 hart 的同步 | 无效 | 重新遍历在父项停止，访问会报页错误 |
| 写入大页叶子并完成新映射的同步 | 2 MiB 页的叶子 `0x18000053` | 分别指向 `0x600035e8`、`0x600045e8` |

</div>

表中假设新物理范围已经备好，页权限也满足合并条件。系统需协调正在访问这段地址的线程，因为清 V 与重建映射之间存在暂时无法翻译的窗口。安装新叶子后，本例再次同步，再允许依赖新映射的访存，以覆盖可能缓存过的无效表项。若还有软件引用下一级页表，也须满足相应的回收条件，才能把旧表页重用。

## 用 C 复算本地同步与远端同步 {#sv39-program}

程序用 `PtEntry` 数组表示位于给定物理地址上的 PTE。两个 `Hart` 对象各有自己的 TLB。表项记录 ASID、虚拟页前缀、页大小和叶子 PTE。`walk` 逐项算出 PTE 的物理地址，并从数组取出内容。`covers` 比较表项有效位、ASID 和虚拟页前缀。在命中路径上，权限检查和物理地址拼接都使用缓存的叶子 PTE。给 `load_word` 同一个虚拟地址时，它先查所属 hart 的 TLB，再决定是否沿根表走三级。代码覆盖题设下的非全局 U 模式加载，时间表由 `main` 逐步安排。一次写入数组代表页表更新已经可见，`invalidate_leaf` 代表指定 hart 已完成相应范围的翻译同步。程序用顺序调用表达事件，省略数据栅栏、中断传递和完成通知的具体实现。

保存为 `sv39_walk.c`。用 `gcc -std=c11 -O2 -Wall -Wextra sv39_walk.c -o sv39_walk` 编译，再运行 `./sv39_walk`。在 Windows PowerShell 中运行 `.\sv39_walk.exe`。

```c
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum {
    PTE_V = 1u << 0, PTE_R = 1u << 1, PTE_W = 1u << 2, PTE_X = 1u << 3,
    PTE_U = 1u << 4, PTE_G = 1u << 5, PTE_A = 1u << 6, PTE_D = 1u << 7,
    USER_READ = PTE_V | PTE_R | PTE_U | PTE_A,
    LEAF = 0x98018, TLB_SLOTS = 2
};
static const uint64_t VA = 0x404035e8;

typedef struct { uint64_t address, pte; } PtEntry;
typedef struct { unsigned asid; uint64_t root; } AddressSpace;
typedef struct {
    bool valid;
    unsigned asid, shift;
    uint64_t prefix, pte;
} TlbEntry;
typedef struct { TlbEntry tlb[TLB_SLOTS]; } Hart;

static PtEntry page_table[] = {
    {0x90008, (0x94u << 10) | PTE_V},
    {0x94010, (0x98u << 10) | PTE_V},
    {LEAF,    (0x123u << 10) | USER_READ},
    {0x98020, (0x565u << 10) | USER_READ},
    {0xa0008, (0xa4u << 10) | PTE_V},
    {0xa4010, (0xa8u << 10) | PTE_V},
    {0xa8018, (0x777u << 10) | USER_READ}
};

static uint64_t *pte_at(uint64_t physical_address)
{
    for (size_t i = 0; i < sizeof page_table / sizeof page_table[0]; ++i) {
        if (page_table[i].address == physical_address)
            return &page_table[i].pte;
    }
    return NULL;
}

static bool covers(TlbEntry entry, unsigned asid, uint64_t va)
{
    return entry.valid && entry.asid == asid && (va >> entry.shift) == entry.prefix;
}

static void invalidate_leaf(Hart *hart, unsigned asid, uint64_t va)
{
    for (unsigned i = 0; i < TLB_SLOTS; ++i) {
        if (covers(hart->tlb[i], asid, va))
            hart->tlb[i].valid = false;
    }
}

static void invalidate_asid(Hart *hart, unsigned asid)
{
    for (unsigned i = 0; i < TLB_SLOTS; ++i) {
        if (hart->tlb[i].valid && hart->tlb[i].asid == asid)
            hart->tlb[i].valid = false;
    }
}

static const char *walk(AddressSpace space, uint64_t va, TlbEntry *leaf,
                        uint64_t visited[3], unsigned *count)
{
    uint64_t table = space.root;
    for (int level = 2; level >= 0; --level) {
        unsigned shift = 12 + 9 * (unsigned)level;
        uint64_t address = table + ((va >> shift) & 0x1ff) * 8;
        visited[(*count)++] = address;

        uint64_t *entry = pte_at(address);
        uint64_t pte = entry ? *entry : 0;
        if ((pte >> 54) || !(pte & PTE_V) || ((pte & PTE_W) && !(pte & PTE_R)))
            return "invalid PTE";
        if (pte & PTE_G)
            return "global mapping outside the model";

        table = (pte >> 10) << 12;
        if (pte & (PTE_R | PTE_X)) {
            if (table & ((UINT64_C(1) << shift) - 1))
                return "misaligned superpage";
            *leaf = (TlbEntry){true, space.asid, shift, va >> shift, pte};
            return NULL;
        }
        if (pte & (PTE_U | PTE_A | PTE_D))
            return "reserved bits in non-leaf PTE";
    }
    return "no leaf";
}

static int word_at(uint64_t pa)
{
    switch (pa) {
    case 0x1235e8: return 37;
    case 0x5675e8: return 52;
    case 0x7775e8: return 81;
    case 0x600035e8: return 37;
    case 0x5655e8:
    case 0x600045e8: return 61;
    case 0x601ff5e8: return 48;
    case 0x804035e8: return 37;
    default:
        fputs("address outside the example\n", stderr);
        exit(EXIT_FAILURE);
    }
}

static void load_word(Hart *hart, unsigned id, AddressSpace space, uint64_t va)
{
    printf("h%u asid=%u ", id, space.asid);
    uint64_t sign_extension = UINT64_MAX >> 39;
    if ((va >> 39) != (((va >> 38) & 1) ? sign_extension : 0)) {
        puts("fault invalid virtual address");
        return;
    }

    TlbEntry entry = {0};
    TlbEntry *slot = &hart->tlb[0];
    for (unsigned i = 0; i < TLB_SLOTS; ++i) {
        if (covers(hart->tlb[i], space.asid, va)) {
            entry = hart->tlb[i];
            break;
        }
        if (!hart->tlb[i].valid)
            slot = &hart->tlb[i];
    }

    uint64_t visited[3];
    unsigned count = 0;
    const char *fault = entry.valid ? NULL : walk(space, va, &entry, visited, &count);
    if (!fault && (entry.pte & (PTE_R | PTE_U)) != (PTE_R | PTE_U))
        fault = "U read permission";
    if (!fault && !(entry.pte & PTE_A))
        fault = "A bit";
    if (fault) {
        printf("fault %s\n", fault);
        return;
    }

    if (count != 0)
        *slot = entry;
    uint64_t offset = va & ((UINT64_C(1) << entry.shift) - 1);
    uint64_t pa = ((entry.pte >> 10) << 12) | offset;
    printf("%s pa=0x%" PRIx64 " value=%d", count ? "walk" : "hit", pa, word_at(pa));
    for (unsigned i = 0; i < count; ++i)
        printf(" 0x%" PRIx64, visited[i]);
    putchar('\n');
}

int main(void)
{
    const AddressSpace a = {7, 0x90000}, b = {8, 0xa0000};
    Hart h0 = {0}, h1 = {0};
    uint64_t *target = pte_at(LEAF);
    if (!target)
        return EXIT_FAILURE;

    load_word(&h0, 0, a, VA);
    load_word(&h1, 1, a, VA);
    load_word(&h0, 0, b, VA);

    *target = (0x567u << 10) | USER_READ;
    invalidate_leaf(&h0, a.asid, VA);
    load_word(&h0, 0, a, VA);
    load_word(&h1, 1, a, VA);

    invalidate_leaf(&h1, a.asid, VA);
    load_word(&h1, 1, a, VA);
    load_word(&h0, 0, b, VA);

    *target &= ~(uint64_t)PTE_U;
    invalidate_leaf(&h0, a.asid, VA);
    load_word(&h0, 0, a, VA);

    puts("reuse ASID 7 with a different root");
    Hart local = {0};
    *target = (UINT64_C(0x123) << 10) | USER_READ;
    const AddressSpace recycled = {a.asid, b.root};
    load_word(&local, 0, a, VA);
    load_word(&local, 0, b, VA);
    load_word(&local, 0, recycled, VA);
    invalidate_asid(&local, recycled.asid);
    load_word(&local, 0, recycled, VA);

    uint64_t *middle = pte_at(0x94010);
    uint64_t *root_leaf = pte_at(0x90008);
    if (!middle || !root_leaf)
        return EXIT_FAILURE;
    /* 先用空 TLB 分别比较三种页表布局。 */
    puts("2 MiB leaf");
    h0 = (Hart){0};
    *middle = (UINT64_C(0x60000) << 10) | USER_READ;
    load_word(&h0, 0, a, VA);
    load_word(&h0, 0, a, 0x405ff5e8);
    load_word(&h0, 0, a, 0x406005e8);

    puts("misaligned 2 MiB leaf");
    h0 = (Hart){0};
    *middle = (UINT64_C(0x60001) << 10) | USER_READ;
    load_word(&h0, 0, a, VA);

    puts("1 GiB leaf");
    h0 = (Hart){0};
    *root_leaf = (UINT64_C(0x80000) << 10) | USER_READ;
    load_word(&h0, 0, a, VA);

    puts("promote two cached 4 KiB mappings");
    h0 = h1 = (Hart){0};
    *root_leaf = (UINT64_C(0x94) << 10) | PTE_V;
    *middle = (UINT64_C(0x98) << 10) | PTE_V;
    *target = (UINT64_C(0x123) << 10) | USER_READ;
    const uint64_t neighbor = 0x404045e8;
    load_word(&h0, 0, a, VA);
    load_word(&h1, 1, a, neighbor);

    *middle = 0;
    invalidate_asid(&h0, a.asid);
    invalidate_asid(&h1, a.asid);
    load_word(&h0, 0, a, VA);
    load_word(&h1, 1, a, neighbor);

    *middle = (UINT64_C(0x60000) << 10) | USER_READ;
    invalidate_asid(&h0, a.asid);
    invalidate_asid(&h1, a.asid);
    load_word(&h0, 0, a, VA);
    load_word(&h1, 1, a, neighbor);
}
```

```text
h0 asid=7 walk pa=0x1235e8 value=37 0x90008 0x94010 0x98018
h1 asid=7 walk pa=0x1235e8 value=37 0x90008 0x94010 0x98018
h0 asid=8 walk pa=0x7775e8 value=81 0xa0008 0xa4010 0xa8018
h0 asid=7 walk pa=0x5675e8 value=52 0x90008 0x94010 0x98018
h1 asid=7 hit pa=0x1235e8 value=37
h1 asid=7 walk pa=0x5675e8 value=52 0x90008 0x94010 0x98018
h0 asid=8 hit pa=0x7775e8 value=81
h0 asid=7 fault U read permission
reuse ASID 7 with a different root
h0 asid=7 walk pa=0x1235e8 value=37 0x90008 0x94010 0x98018
h0 asid=8 walk pa=0x7775e8 value=81 0xa0008 0xa4010 0xa8018
h0 asid=7 hit pa=0x1235e8 value=37
h0 asid=7 walk pa=0x7775e8 value=81 0xa0008 0xa4010 0xa8018
2 MiB leaf
h0 asid=7 walk pa=0x600035e8 value=37 0x90008 0x94010
h0 asid=7 hit pa=0x601ff5e8 value=48
h0 asid=7 fault invalid PTE
misaligned 2 MiB leaf
h0 asid=7 fault misaligned superpage
1 GiB leaf
h0 asid=7 walk pa=0x804035e8 value=37 0x90008
promote two cached 4 KiB mappings
h0 asid=7 walk pa=0x1235e8 value=37 0x90008 0x94010 0x98018
h1 asid=7 walk pa=0x5655e8 value=61 0x90008 0x94010 0x98020
h0 asid=7 fault invalid PTE
h1 asid=7 fault invalid PTE
h0 asid=7 walk pa=0x600035e8 value=37 0x90008 0x94010
h1 asid=7 walk pa=0x600045e8 value=61 0x90008 0x94010
```

第四、五行对应表中只完成了本地同步的状态。hart 0 重新遍历，三个 PTE 的物理地址仍和开头一样，因为改动的是最后一项的**内容**。此时 hart 1 的 `covers` 仍能找到旧表项，直接使用里面的 PPN 和权限。第六行显示它同步后也走到新页。第七行的 ASID 8 命中是模型按指定范围失效的结果。撤销 U 权限的例子只在 hart 0 重算加载，完成整次跨核权限变更时，仍须处理 hart 1 的翻译。

合并大页的一组输出中，两次报错是为了检查清 V 后的中间状态。最后两次遍历的 PTE 地址完全相同，物理结果仍相差 4 KiB。差值来自大页偏移，原来的两条末级 PTE 已无需读取。模型的 TLB 只存成功的翻译，第二次同步仍保留在程序里，对应真实实现可能保存无效 PTE 的情形。

## 一页改成只读后，另一个核什么时候不能再写 {#x86-mprotect}

一个程序用 `mmap` 取得读写内存，填好一页查找表，再调用 `mprotect(page, 4096, PROT_READ)` 把它设为只读。假定这是一张已经写过的 4 KiB 私有匿名页，基址是 `0x60004000`，物理页框号是 `0x123`。线程 A 发起系统调用，线程 B 和 A 共享地址空间，正在另一颗逻辑 CPU 上运行。B 等 A 通知改完后，尝试写 `0x60004120`。为什么内核不能在页表项改好后就返回？

### 一次权限变更涉及三处状态

下面以原生 x86-64 上的 Linux v6.12 为例，假定上级分页结构允许用户写入，且没有保护键等其他限制。地址偏移 `0x120` 在这张页里。读和写走同一份映射，内核此次修改的是写入权限。

| 状态所在位置 | 修改前 | 修改完成后 | 作用 |
| --- | --- | --- | --- |
| 内核的虚拟内存区域（VMA） | `VM_WRITE` 置位 | `VM_WRITE` 清零 | 描述这段地址允许的访问，包括出错后内核能否放行 |
| 物理内存里的叶子 PTE | 页框 `0x123`，`_PAGE_RW=1` | 页框 `0x123`，`_PAGE_RW=0` | 为重新遍历页表的 CPU 提供映射和权限 |
| 各逻辑 CPU 的地址翻译缓存 | 可能有可写的旧翻译 | 旧翻译失效，后续可填入只读翻译 | TLB 命中时，CPU 可以用这里缓存的权限判断本次访问 |

Linux 进入 `mprotect_fixup()` 后调整相应 VMA 的权限，`vma_set_page_prot()` 据此更新用于设置表项的保护属性。接着 `change_protection()` 走到普通页的 `change_pte_range()`。对本例已经存在的叶子项，内核在页表锁保护下取出旧项，用 `pte_modify()` 生成新项，再提交到页表。原有页框号仍是 `0x123`。因此读同一地址时，物理地址依旧是 `0x123120`。

### 改完 PTE，为什么还要等待远端

假设 A 和 B 都缓存过可写翻译。A 写入 PTE 后，B 的一次 TLB 命中仍可能取到旧写权限。数据缓存一致性让其他 CPU 重新读取 PTE 时看见新值。TLB 保存的是之前从页表得到的翻译和权限，命中时可以跳过这次页表读取。

提交 PTE 后，x86 的 `pte_needs_flush()` 会检查有无需要失效的变化。`_PAGE_RW` 从 1 变为 0 命中这项检查。随后 `tlb_flush_pte_range()` 把 `[0x60004000, 0x60005000)` 记入 `mmu_gather` 的待处理范围。记录范围时可以合并多个修改，真正的失效可以在结束 VMA 处理或收尾时提交。

原生 x86 的范围失效路径随后处理本地翻译，并通知仍在相关 CPU 上使用的翻译上下文。本例 B 正在运行同一地址空间，远端处理需要完成相应失效，调用方才可结束这次同步。Linux 用代数记录每个逻辑 CPU 对该地址空间处理到了哪一次变更。下节会用两次通知解释为什么有时可以只失效一页，有时需要扩大范围。

| A 执行到哪里 | B 对同一地址执行用户态存储时，CPU 使用的权限 |
| --- | --- |
| 新 PTE 已写好，B 尚未处理失效 | 若命中旧的可写翻译，仍可能允许写入 |
| B 已处理失效，下一次存储重新取得翻译 | 使用新的只读权限，产生页错误 |
| `mprotect` 成功返回，A 通知 B 开始写 | B 必须按只读权限执行，普通用户进程收到 `SIGSEGV`，本例的 `si_code` 为 `SEGV_ACCERR` |

最后一行的“通知”需要正常的线程同步，例如互斥量或原子标志，使 B 确认调用已经返回。假如 B 在变更尚未完成时就执行了存储，内核完成失效也不会回滚已经成功的写入。

### 用 C 跟踪两个 CPU 各自看到的权限

下面是可以直接运行的教学模型。它只保存叶子 PTE 和两份 TLB 权限，假定两个 CPU 都曾缓存这张页。每次查询时，TLB 命中便复用已有权限，未命中就从 PTE 填入。为了让表里的时序清楚可见，模型由 `main` 顺序交付本地和远端的失效事件。

```c
#include <stdbool.h>
#include <stdio.h>

struct Entry {
    bool valid;
    bool writable;
};

struct Mapping {
    bool pte_writable;
    struct Entry tlb[2];
};

static const char *check_store(struct Mapping *mapping, unsigned cpu)
{
    struct Entry *entry = &mapping->tlb[cpu];
    if (!entry->valid) {
        entry->writable = mapping->pte_writable;
        entry->valid = true;
    }
    return entry->writable ? "write allowed" : "protection fault";
}

int main(void)
{
    struct Mapping mapping = { true, { { true, true }, { true, true } } };

    mapping.pte_writable = false;
    mapping.tlb[0].valid = false;
    printf("CPU 0 after local invalidate: %s\n", check_store(&mapping, 0));
    printf("CPU 1 before remote invalidate: %s\n", check_store(&mapping, 1));

    mapping.tlb[1].valid = false;
    printf("CPU 1 after remote invalidate: %s\n", check_store(&mapping, 1));
    return 0;
}
```

```text
CPU 0 after local invalidate: protection fault
CPU 1 before remote invalidate: write allowed
CPU 1 after remote invalidate: protection fault
```

::: details 练习｜B 从未访问这张页

保留 A、B 共享地址空间的条件，把 B 的初始 TLB 表项设为无效。等 A 写完 PTE、但尚未交付远端失效时，B 第一次写这张页，会得到哪项权限？

B 未命中 TLB，从已经更新的 PTE 取得只读权限，所以存储产生保护错误。内核按可能保有旧翻译的上下文协调失效，通常没有逐页探测对方 TLB 内容的依据。
:::

## 两次页表更新先后到达，CPU 怎样补齐失效 {#x86-tlb-generation}

前面的跨核例题只改一项 PTE。实际系统可能有两个线程同时修改同一个地址空间。接收方要判断，自己收到的这次通知能否覆盖此前所有尚未处理的更新。这里用 Linux v6.12 的 x86 路径说明。题设启用了 PCID，先关闭页表隔离，关注当前逻辑 CPU 上这个地址空间的非全局翻译。若启用了页表隔离，还要按[用户和内核两份 PCID 的规则](./microarch-04f-page-table-isolation.md#pti-tlb)处理对应的翻译。

Linux 为每个地址空间维护 `mm->context.tlb_gen`。需要同步的页表更新会推进这一代数。每个逻辑 CPU 还为本地的动态 ASID 槽保存 `ctx_id` 和 `tlb_gen`。前者说明这一槽目前分给了哪个地址空间，后者说明这颗逻辑 CPU 在这个槽上已处理到哪一代。代数保存在软件状态中。硬件仍用当前 PCID 等信息匹配非全局翻译，可以在页表已经更新后继续命中旧项，直到内核执行适当的失效。

设 CPU 2 正在使用进程 A，当前槽的本地代数为 8。它缓存了两个非全局页 U 和 V。U 的旧翻译允许写入，V 的旧翻译指向物理页 `0x22000`。其他 CPU 按下面的顺序更新页表，但发给 CPU 2 的处理顺序可能与递增顺序不同。两次更新在本题都只要求按地址失效一页。

| 页表更新 | 新代数 | 远端通知要求的范围 |
| --- | ---: | --- |
| 将 U 从可写改为只读 | 9 | 只失效 U |
| 将 V 改映到 `0x35000` | 10 | 只失效 V |

`flush_tlb_func()` 收到通知时，会把通知代数与本地代数、地址空间的当前代数比较。如果通知已被处理，直接跳过。如果请求按地址失效，而且通知正好是本地的下一代、同时也是地址空间当前的最新一代，便可只失效通知给定的地址。若本地落后而这些条件不全满足，该路径可清掉当前上下文的非全局翻译，并将本地代数推进到读到的最新代数。范围中的地址只说明**这一代**改了哪些页，无法覆盖跳过的更新。

| CPU 2 收到通知时的状态 | 实际处理 | 处理后 |
| --- | --- | --- |
| 通知 9，本地 8，全局 9 | 只失效 U | 本地代数 9，V 的原翻译此时仍可使用 |
| 通知 10，本地 9，全局 10 | 只失效 V | 本地代数 10，两个旧翻译都已失效 |
| 通知 10 先到，本地 8，全局 10 | 清掉该上下文的非全局翻译 | 本地代数 10，也覆盖了未单独处理的 U |
| 第一条处理的是通知 9，但全局已经为 10，本地仍是 8 | 同样清掉该上下文的非全局翻译 | 可直接追到 10，后续通知 10 已无额外工作 |

第三行里，若只失效 V 却把本地推进到 10，就会错误地宣称 U 的旧写权限也处理完了。迟到的通知 9 接着会被当成已经处理，留下错误的可写翻译。第四行的条件用途不同：通知 9 确实是本地的下一代，清除 U 可以安全推进到 9。Linux 在看到全局已到 10 时选择一次扩大范围，省去随后再追一代。这里的整范围处理指本例的当前地址空间上下文，不应从中推出该 CPU 所有 PCID 或全局页都被清除。

以下 C11 教学模型用两位表示 U、V 的旧翻译是否残留，只复算这一段通知判定。每次运行从两份旧翻译都还在开始。调用者为每次读取提供当时的最新代数。代码假定 CPU 2 正在使用 A，通知仍指向这个地址空间，并省略 lazy TLB、切换根页表以及其他 PCID 的路径。

```c
#include <stdio.h>

enum { U = 1, V = 2 };
struct Local { unsigned generation, stale; };

static void handle(struct Local *cpu, unsigned request, unsigned latest,
                   unsigned changed_page)
{
    const char *action = "skip";
    if (request > cpu->generation && latest > cpu->generation) {
        if (request == cpu->generation + 1 && request == latest) {
            cpu->stale &= ~changed_page;
            action = changed_page == U ? "invalidate U" : "invalidate V";
        } else {
            cpu->stale = 0;
            action = "invalidate context";
        }
        cpu->generation = latest;
    }
    printf("request=%u latest=%u: %s; local=%u old=%u\n",
           request, latest, action, cpu->generation, cpu->stale);
}

int main(void)
{
    struct Local ordered = {8, U | V};
    handle(&ordered, 9, 9, U);
    handle(&ordered, 10, 10, V);

    struct Local reversed = {8, U | V};
    handle(&reversed, 10, 10, V);
    handle(&reversed, 9, 10, U);

    struct Local behind = {8, U | V};
    handle(&behind, 9, 10, U);
    handle(&behind, 10, 10, V);
    return 0;
}
```

```text
request=9 latest=9: invalidate U; local=9 old=2
request=10 latest=10: invalidate V; local=10 old=0
request=10 latest=10: invalidate context; local=10 old=0
request=9 latest=10: skip; local=10 old=0
request=9 latest=10: invalidate context; local=10 old=0
request=10 latest=10: skip; local=10 old=0
```

::: details 练习｜CPU 2 已经切到另一个进程

假定 CPU 2 切到进程 B，但还保留 A 的 ASID 槽。通知处理结束后，下次调度 A，发现这个槽的 `ctx_id` 仍属于 A、本地代数却停在 8。能否保留槽里的旧翻译？

不能。Linux 切换地址空间时，可以找到 `ctx_id` 匹配的槽，但本地代数落后于地址空间的当前代数 10。`choose_new_asid()` 因此要求失效，再使用这个槽运行 A。地址空间身份匹配，只说明找到了先前的槽；它仍须通过版本检查。
:::

## 同一张页表，为什么两个线程的读写权限可以不同 {#x86-pkru}

前面的 Sv39 例题里，修改页表权限以后要考虑旧 TLB 项。x86-64 也有一类由页表控制的权限，但允许线程在不修改页表的情况下进一步收紧。设一个进程有一页配置数据：更新线程偶尔修改，读取线程使用同一虚拟地址查看。两个线程共享页表和物理页。为使读取线程的普通代码无法误写配置，可以把这页交给一个保护键，并分别为两个线程设置权限。下面只讨论启用 `CR4.PKE` 时，普通用户态指令对用户页的访问。

### 页表保存键号，PKRU 保存这个线程的限制

对于本例中的 x86-64 4 KiB 页，叶子 PTE 的位 62 至 59 保存一个四位保护键编号，范围是 0 至 15。保护键编号随页表翻译得到。处理器还用当前逻辑处理器上的 **PKRU**（Protection Key Rights Register for User Pages）寄存器保存 16 组权限。操作系统在调度时保存和恢复线程的状态，所以两个线程即使共用这张页表，也可以有不同的 PKRU。以虚拟页 `0x40403000` 映射到物理页 `0x123000` 为例，权限判断涉及下面三项输入。

| 状态所在位置 | 本例的数据 | 判定时怎样用 |
| --- | --- | --- |
| 4 KiB 页的叶子 PTE | 键号 3，页原本可读写，禁止取指 | 翻译给出物理页、基础访问许可和键号 |
| 当前线程的 32 位 PKRU | 键 3 对应位 `[7:6]` | 取出 `WD` 和 `AD`，对数据访问加上限制 |
| 当前内存操作 | 用户态加载、存储或取指 | 加载看 `AD`，存储还看 `WD`，取指按通常的执行权限检查 |

对键号 `k`，**AD**（Access Disable）在位 `2k`，置 1 会禁止数据读取和写入。**WD**（Write Disable）在位 `2k + 1`，置 1 会禁止写入。键 3 的 AD 在位 6，WD 在位 7。假定只观察键 3 这一组，其他位保持各线程原有设置。`0x80` 表示这一组只置 WD，`0x40` 表示只置 AD。基础页权限始终有效：通过 PKRU 这一关以后，页原本禁止的访问仍会遇到页保护错误。

| 普通页权限 | 键 3 对应的 PKRU 掩码值 | 用户态加载 | 用户态存储 | 取指 |
| --- | --- | --- | --- | --- |
| 可读写、不可执行 | `0x00` | 允许 | 允许 | 拒绝 |
| 可读写、不可执行 | `0x80` | 允许 | 保护键拒绝 | 拒绝 |
| 可读写、不可执行 | `0x40` | 保护键拒绝 | 保护键拒绝 | 拒绝 |
| 只读、不可执行 | `0x00` | 允许 | 页权限拒绝 | 拒绝 |

在支持保护键的 x86-64 Linux 上，更新线程可以保持此键可写，读取线程可设 `PKEY_DISABLE_WRITE`。例如读取线程误把一次读取写成存储时，页面已经存在，地址翻译也可以命中，但 CPU 仍会产生 `#PF`。在第二行这种只有保护键拒绝的用户态写入中，错误码的 `PK` 位置 1；Linux 向线程交付 `SIGSEGV` 时用 `SEGV_PKERR` 标识保护键原因。第四行中 PKRU 没有拒绝，故障来自基础页权限，Linux 通常报告 `SEGV_ACCERR`。上述错误归因只在例题给定的权限组合下使用，真实故障还要看地址是否有映射和异常实际报告的原因。

### 改寄存器与换页的键号是两种操作

Linux 的 `pkey_alloc()` 分配一个可用键号，`pkey_mprotect()` 为指定虚拟区间设置基础保护属性及页的键号。分配结果由系统决定，键号 3 仅是这里的题设。绑定以后，线程通过 glibc 的 `pkey_set()` 修改自己的键权限。在 x86 上，对 PKRU 的读写由 `RDPKRU` 和 `WRPKRU` 完成。若更新线程临时开放写入，执行 `pkey_set(key, 0)`，只改变当前线程的 PKRU。虚拟页对应的物理页和页表中的键号都保持原值，因此此操作不需要重写页表或发出 TLB shootdown。读取线程的权限也保持原值。

反过来，若用 `pkey_mprotect()` 把同一页从键 3 改绑到键 5，变化的是映射本身。即使虚拟地址和物理页号都一样，后续翻译必须使用新键号。内核负责使这次修改对使用该地址空间的 CPU 生效，不能只让调用线程改自己的 PKRU。键号还是进程范围内会复用的资源。释放键之前要先取消仍引用该键的映射，或者把这些页改绑到其他键，否则日后再分配到相同编号时，旧页也会受新用途的权限设置影响。

用户态能修改自身 PKRU，因此这种用法适合给受控代码加上误访问保护。若要把任意同进程代码当作互不信任的主体，还要有额外的约束来控制谁能修改权限。取指则由页的执行权限决定。比如一页原本允许执行，即便为它的键打开 AD，也只能阻止数据访问，不能用它实现禁止取指。

### 用 C 复算页键号与线程权限 {#x86-pkru-model}

模型输入一项教学用的叶子 PTE、线程的 PKRU 值和访问种类。假定映射有效，上层页表允许用户访问，并且执行保护已启用。代码直接取 PTE 的键号，取指检查 XD 位，数据访问再按表中的规则合成权限。它模拟架构可见的判定，不去执行系统调用或故意触发异常。

```c
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

enum Access { LOAD, STORE, FETCH };
static const uint64_t PTE_WRITE = UINT64_C(1) << 1;
static const uint64_t PTE_XD = UINT64_C(1) << 63;

static bool allows(uint64_t pte, uint32_t pkru, enum Access access)
{
    if (access == FETCH) return !(pte & PTE_XD);
    if (access == STORE && !(pte & PTE_WRITE)) return false;

    const unsigned key = (pte >> 59) & 15;
    const unsigned rights = (pkru >> (2 * key)) & 3;
    const unsigned disabled = access == STORE ? 3 : 1;
    return (rights & disabled) == 0;
}

static void show(const char *name, uint64_t pte, uint32_t pkru)
{
    printf("%s: load=%d store=%d fetch=%d\n", name,
           allows(pte, pkru, LOAD), allows(pte, pkru, STORE),
           allows(pte, pkru, FETCH));
}

int main(void)
{
    const uint64_t key3_rw = (UINT64_C(3) << 59) | PTE_XD | 0x123007;
    show("writer", key3_rw, 0);
    show("reader", key3_rw, 0x80);
    show("blocked", key3_rw, 0x40);
    show("read-only PTE", key3_rw & ~PTE_WRITE, 0);
    show("executable PTE", key3_rw & ~PTE_XD, 0x40);
    return 0;
}
```

```text
writer: load=1 store=1 fetch=0
reader: load=1 store=0 fetch=0
blocked: load=0 store=0 fetch=0
read-only PTE: load=1 store=0 fetch=0
executable PTE: load=0 store=0 fetch=1
```

::: details 练习｜换键后，原来的写保护还生效吗

保持读取线程 `PKRU = 0x80`，把可读写页从键 3 改绑成键 5，并让新的翻译生效。这个线程现在能写该页吗？若仍要限制它写，键 5 要改哪一位？

能写。`0x80` 仍限制键 3 的写入，键 5 的 AD 位 10 与 WD 位 11 均为 0。要禁止该线程写键 5 的页，应把位 11 置 1，也就是合入掩码 `0x800`。修改页的键号决定查哪组位，修改线程的 PKRU 决定这组位如何判定访问。
:::

## 虚拟机里的加载要查几次页表 {#sv39-two-stage}

把开头的程序放进一台 RISC-V 虚拟机，仍从 `0x404035e8` 执行四字节加载。客户机操作系统负责第一段映射，虚拟机监控器负责第二段。RISC-V H 扩展把这两段分别称为 VS 阶段和 G 阶段。

| 阶段 | 输入 | 根表位置由谁给出 | 输出 |
| --- | --- | --- | --- |
| VS 阶段，Sv39 | 客户机虚拟地址（GVA） | `vsatp` 给出根表的客户机物理页号，带客户机的 ASID | 客户机物理地址（GPA） |
| G 阶段，Sv39x4 | 客户机物理地址（GPA） | `hgatp` 给出根表的监管者物理页号，并标识 VMID | 监管者物理地址（SPA），用于实际内存访问 |

客户机仍用原来的三级页表。变化在于表中的 `0x90000`、`0x94000`、`0x98000` 都是 GPA。遍历器每次想读一项 VS 阶段的 PTE，必须先把这个表项的 GPA 交给 G 阶段，拿到实际的 SPA。VS 阶段走到叶子后，得到的目标 GPA 还要再做一次 G 阶段翻译。G 页表本身已经用 SPA 寻址，读它的表项无需再套一层翻译。

### 从客户机的第一项 PTE 算到内存 {#sv39-stage-g}

Sv39x4 的名字里的 `x4` 指根表有四倍的表项。原 Sv39 的最高索引是 9 位，Sv39x4 用 11 位，也就是 GPA 的位 40 至 30。根表有 2048 项，每项 8 字节，基址须对齐到 16 KiB。下面两级仍各用 9 位索引，页内偏移仍是 12 位。题设 `hgatp` 指向 SPA `0x80000000` 的根表，根表第 0 项指向 `0x80004000`，中间表第 0 项指向 `0x80005000`。这三个页表地址都处在监管者物理地址空间。

令 G 阶段把本例用到的四个 4 KiB 页分别映到对应的 `GPA + 0x40000000`。所有用到的叶子都已设置 A 位，并允许本题的加载。第一次 VS 查表需要读 GPA `0x90008`。它的 G 索引是 0、0、`0x90`，页内偏移为 8。因此 G 阶段依次读 `0x80000000`、`0x80004000`、`0x80005000 + 0x90 × 8 = 0x80005480`。最后一项给出物理页号 `0x40090`，取得 SPA `0x40090008`。直到这时，才能从该位置读回 VS 根表项中的 `0x25001`。

| 为什么需要这次 G 翻译 | 要翻译的 GPA | G 阶段最后读的 PTE 地址 | 得到的 SPA |
| --- | --- | --- | --- |
| 取 VS 根表项 | `0x90008` | `0x80005480` | `0x40090008` |
| 取 VS 中间表项 | `0x94010` | `0x800054a0` | `0x40094010` |
| 取 VS 叶子项 | `0x98018` | `0x800054c0` | `0x40098018` |
| 取原加载的数据 | `0x1235e8` | `0x80005918` | `0x401235e8` |

若 TLB 和遍历器都不能复用任何翻译或中间结果，这个模型共读 `4 × 3 = 12` 项 G 阶段 PTE，另读 3 项 VS 阶段 PTE，一共 15 次表项读取，最后才有原来的数据加载。这里数的是翻译过程中发出的表项读取，普通缓存可能已存有这些字节。尤其表中四次 G 翻译都经过相同的上两级，遍历缓存若能复用这些结果，就无需读足 12 次 G 阶段 PTE。合并保存最终翻译的 TLB 还可以在后续命中时跳过这条遍历路径。不同虚拟机可以把同一个客户机虚拟地址映到不同内存，图 3 中的 VMID 正是用来区分这类翻译上下文的字段之一。

::: details 练习｜只把 G 阶段换成一张 2 MiB 大页

保留客户机的三层页表，只把 G 阶段的中间表第 0 项改为 2 MiB 叶子，从 GPA `0x0` 映射到 SPA `0x40000000`。假设所有条件仍允许加载且没有翻译复用，最终取数地址和表项读取次数各是多少？

四个 GPA 都小于 `0x200000`。G 阶段现在每次读两项就停止，把 GPA 的低 21 位加到对齐的物理基址。最终地址仍为 `0x401235e8`，表项读取变为 `4 × 2 + 3 = 11` 次。改变的是每次第二阶段遍历的深度，客户机的三个表项依旧需要读取。
:::

### 同一条加载，中途和最后都可能报客户机页错误 {#sv39-guest-fault}

G 阶段也检查叶子 PTE 的读写执行权限，而且检查 U 位时，一律把访问当作用户级，包括那三次由 VS 遍历器发起的 PTE 读取。表中 G 阶段的可读叶子因此还须允许这一访问级别。现在把 GPA `0x98000` 对应的 G 叶子 U 位清零，前三次查表中的最后一次会在 G 阶段失败，连 VS 的叶子项都读不到。若改为清除 GPA `0x123000` 对应的 G 叶子的 U 位，则 VS 阶段已经给出 `0x1235e8`，失败发生在原数据加载的 G 翻译。

这两种情形都属于加载客户机页错误。若陷阱到达 HS 模式，且平台为这次陷阱提供相应地址，`htval` 报告失败 GPA 右移两位的值。第一种失败的 GPA 是 VS 页表项地址 `0x98018`，右移得 `0x26006`。第二种才是数据地址 `0x1235e8`，右移得 `0x48d7a`。据此读错误记录时，要先判断失败的是一笔隐式页表读取，还是程序发起的数据读取。

### 监控器改了第二阶段映射，哪些旧翻译要失效 {#sv39-hfence}

沿用 `0x404035e8 → 0x1235e8 → 0x401235e8`。设这条翻译属于 VMID 7，客户机还给同一个物理页安排了另一个虚拟地址。虚拟机监控器现在把 VMID 7 的 GPA 页 `0x123000` 改映到 SPA 页 `0x40345000`，各份 VS 页表保持原样。下表假定这些地址在同一个 hart 上都曾被访问过，且硬件可能还记得它们的最终翻译。

| VMID | 客户机虚拟地址 | 中间得到的 GPA | 本次 G 页表更新后的结果 |
| ---: | --- | --- | --- |
| 7 | `0x404035e8` | `0x1235e8` | 从 `0x401235e8` 改为 `0x403455e8` |
| 7 | `0x404075e8` | `0x1235e8` | 同样改为 `0x403455e8` |
| 7 | `0x404045e8` | `0x1245e8` | 仍是 `0x401245e8` |
| 8 | `0x404035e8` | `0x1235e8` | 仍是 `0x501235e8` |

改动来自 G 页表，因此监控器执行 `HFENCE.GVMA`。给 `rs1` 的是 GPA 右移两位，本题可用 `0x123000 >> 2 = 0x48c00`。给 `rs2` 的是 VMID 7。这里说的是两个通用寄存器中的**值**。在指令编码中把某个操作数指定为 `x0`，才表示对应范围不作限制，例如 `HFENCE.GVMA x0, t1` 对 `t1` 指定的 VMID 使用全地址范围。

若硬件分开缓存两阶段结果，前两行仍可保留各自的 GVA 到 GPA 翻译，但两次访问最后都会查到同一个已修改的 G 条目，其旧结果必须失效。若硬件缓存从 GVA 到 SPA 的最终结果，前两行都须撤掉，不能只撤第一条虚拟地址。要精确筛出这两条，最终翻译条目得保留足够多的 GPA 信息。规范也允许硬件把同一 VMID 的翻译都清掉，甚至做范围更大的失效。因此第三、四行映射没有发生改变，但软件不能假定它们的旧条目一定还会命中。

与前面的[跨 hart 页表同步](#sv39-shootdown)一样，本地栅栏只约束本 hart。若虚拟机还在另一个 hart 上运行，监控器应让相关 hart 也观察到新的页表写入并完成同步。要把旧物理页交给新的使用者，必须等相关旧翻译都无法再被使用。

::: details 练习｜改的是客户机自己的一个虚拟地址

保持表中更新后的 G 页表，这一次由监控器更新 VMID 7、ASID 3 的 VS 叶子。只让非全局地址 `0x404035e8` 改映到 GPA `0x1245e8`，另一个虚拟地址 `0x404075e8` 仍指向原页。该用哪条同步指令？两笔加载的新结果分别是什么？

在 `hgatp.VMID` 为 7 的上下文执行 `HFENCE.VVMA`，地址操作数给 `0x404035e8`，ASID 操作数给 3。这次同步的对象是 VS 页表，所以地址无需像 `HFENCE.GVMA` 那样右移。前一笔按新的 GPA 取 `0x401245e8`，后一笔仍按原 GPA 取 `0x403455e8`。两条虚拟地址是否经过同一个 G 页表项，由它们当前各自的 VS 映射决定。
:::

### 用 C 逐笔数出两阶段的表项读取 {#sv39-two-stage-model}

下面的 C11 模型把两套页表都放在同一份以 SPA 寻址的表项数组里。`translate_g` 从 `hgatp` 指定的根表向下走，读取 G 阶段表项。`load_guest` 从 `vsatp` 指定的客户机根表开始，每次先算出表项的 GPA，再调用 `translate_g`，最后按它返回的 SPA 读取 VS 表项。读完 VS 叶子，程序用同一个函数翻译目标数据的 GPA。两类读取分别计数。模型只处理题设中的已对齐四字节加载、已设置的 A 位和合法的上级指针，省略翻译缓存和未用到的权限组合。

保存为 `guest_walk.c`，用 `gcc -std=c11 -O2 -Wall -Wextra guest_walk.c -o guest_walk` 编译运行。

```c
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

enum { V = 1, R = 2, U = 16, A = 64, READABLE = V | R | U | A };
#define PTE(ppn, flags) ((UINT64_C(ppn) << 10) | (flags))

struct Entry {
    uint64_t address, pte;
};

static const struct Entry table[] = {
    {0x80000000, PTE(0x80004, V)},
    {0x80004000, PTE(0x80005, V)},
    {0x80005480, PTE(0x40090, READABLE)},
    {0x800054a0, PTE(0x40094, READABLE)},
    {0x800054c0, PTE(0x40098, READABLE)},
    {0x80005918, PTE(0x40123, READABLE)},
    {0x40090008, PTE(0x94, V)},
    {0x40094010, PTE(0x98, V)},
    {0x40098018, PTE(0x123, READABLE)},
};

struct Walk {
    bool big_g_page;
    uint64_t deny_g_ppn, fault_gpa;
    unsigned g_reads, vs_reads;
};

static uint64_t read_pte(uint64_t address)
{
    for (size_t i = 0; i < sizeof table / sizeof table[0]; ++i)
        if (table[i].address == address)
            return table[i].pte;
    return 0;
}

static uint64_t translate_g(struct Walk *walk, uint64_t gpa)
{
    uint64_t base = 0x80000000;
    for (int level = 2; level >= 0; --level) {
        unsigned shift = 12 + 9 * level;
        unsigned mask = level == 2 ? 0x7ff : 0x1ff;
        uint64_t address = base + ((gpa >> shift) & mask) * 8;
        uint64_t pte = read_pte(address);
        ++walk->g_reads;
        if (walk->big_g_page && address == 0x80004000)
            pte = PTE(0x40000, READABLE);
        if (!(pte & V))
            break;
        base = (pte >> 10) << 12;
        if (pte & R) {
            if (!walk->big_g_page && (gpa >> 12) == walk->deny_g_ppn)
                pte &= ~(uint64_t)U;
            if ((pte & READABLE) != READABLE)
                break;
            return base | (gpa & ((UINT64_C(1) << shift) - 1));
        }
    }
    walk->fault_gpa = gpa;
    return 0;
}

static uint64_t load_guest(struct Walk *walk, uint64_t va)
{
    uint64_t base = 0x90000;
    for (int level = 2; level >= 0; --level) {
        unsigned shift = 12 + 9 * level;
        uint64_t gpa = base + ((va >> shift) & 0x1ff) * 8;
        uint64_t spa = translate_g(walk, gpa);
        if (spa == 0)
            return 0;
        ++walk->vs_reads;
        uint64_t pte = read_pte(spa);
        if (!(pte & V))
            return 0;
        base = (pte >> 10) << 12;
        if (level == 0 && (pte & READABLE) == READABLE)
            return translate_g(walk, base | (va & 0xfff));
    }
    return 0;
}

static void run(const char *name, struct Walk walk)
{
    uint64_t spa = load_guest(&walk, 0x404035e8);
    printf("%s: G=%u VS=%u", name, walk.g_reads, walk.vs_reads);
    if (spa != 0)
        printf(" SPA=0x%" PRIx64 "\n", spa);
    else
        printf(" fault GPA=0x%" PRIx64 " htval=0x%" PRIx64 "\n",
               walk.fault_gpa, walk.fault_gpa >> 2);
}

int main(void)
{
    run("4 KiB", (struct Walk){0});
    run("2 MiB", (struct Walk){.big_g_page = true});
    run("deny VS leaf read", (struct Walk){.deny_g_ppn = 0x98});
    run("deny data read", (struct Walk){.deny_g_ppn = 0x123});
    return 0;
}
```

```text
4 KiB: G=12 VS=3 SPA=0x401235e8
2 MiB: G=8 VS=3 SPA=0x401235e8
deny VS leaf read: G=9 VS=2 fault GPA=0x98018 htval=0x26006
deny data read: G=12 VS=3 fault GPA=0x1235e8 htval=0x48d7a
```

第三行只完成两次 VS 表项读取，因为第三项对应的 GPA 在 G 阶段就失败了。第四行已经完成全部 15 次表项读取，最后一次 G 权限检查仍能阻止实际数据加载。程序打印的是翻译地址和题设有地址报告时的 `htval`，并未模拟取数和异常交付的周期。

## 设备怎样用 IOMMU 翻译 DMA 地址 {#iommu-device-translation}

网卡发送数据时，驱动把缓冲区地址写进发送描述符，网卡随后自行发出读请求。这种由设备直接访问内存的方式叫 DMA（Direct Memory Access，直接内存访问）。请求到达 I/O 内存管理单元（IOMMU）时，关键输入是**请求来自哪个设备、访问哪个地址、要读还是要写**。IOMMU 先按设备身份选择翻译上下文，再查该上下文的页表。设备在描述符里使用的地址，在本例中称为 IOVA（I/O Virtual Address，I/O 虚拟地址）。

在 Linux 驱动里，`dma_map_single(dev, buf, len, DMA_TO_DEVICE)` 接收 CPU 可用的缓冲区指针 `buf`，返回应交给设备的 DMA 地址。驱动先用 `dma_mapping_error()` 检查结果，再把返回的地址写进设备描述符。CPU 访问缓冲区时沿自己的页表走到物理页，网卡则用描述符中的 DMA 地址走 I/O 翻译，最后两路会合到同一缓冲区。发送场景中的 `DMA_TO_DEVICE` 表示数据从内存传给设备，故设备对缓冲区执行的是读。等设备完成后，驱动才用相同的长度和方向解除映射。这里用 IOMMU 实现 DMA 映射，具体平台也可以采用别的实现。

### 先查设备目录，再沿页表走三层

以 RISC-V IOMMU 规范 `20250620` 为准。题设中，设备发出普通的未翻译读写请求，不带进程号；设备由宿主管理。`ddtp` 寄存器给出设备目录表（DDT）的根页号和层数。设目录只有一层，根页物理基址为 `0x80000000`，使用 32 字节的基础格式。这样一页能放 128 个设备上下文。设备号的低七位选一个槽，未使用的高位须为零。设备 A 的 `device_id = 0x12`，所以设备上下文地址为 `0x80000000 + 0x12 × 32 = 0x80000240`。设备 B 的 `device_id = 0x23`，上下文地址为 `0x80000460`。在此之前，IOMMU 还没有用 IOVA 给页表计算索引。

<figure style="margin:1.2rem 0">
<a href="/microarch/riscv-iommu-base-device-context.svg"><img src="/microarch/riscv-iommu-base-device-context.svg" alt="RISC-V IOMMU 基础设备上下文的四个 64 位字，依次为 tc、iohgatp、ta、fsc" width="1024" height="256" loading="lazy" decoding="async" style="background:#fff"></a>
<figcaption>图 4　RISC-V IOMMU 规范的基础设备上下文。图中每行是一个 64 位字，从上到下对应上下文内的字节偏移 0、8、16、24。点击可查看原尺寸。</figcaption>
</figure>

| 字段 | 这笔请求怎样使用它 |
| --- | --- |
| `tc` | `V` 确认上下文有效。`PDTV=0` 表示第一阶段的配置直接从当前上下文取得。 |
| `iohgatp` | 选择第二阶段翻译方案和根页。题设为 `Bare`，第一阶段的翻译结果直接用作系统物理地址。 |
| `ta` | 保存软件分配的 `PSCID`，标识第一阶段地址空间，也用来限定翻译失效的范围。 |
| `fsc` | 保存第一阶段的分页方案和根页号。题设使用 Sv39。 |

支持多个进程地址空间的设备还可以提供 `process_id`。在启用进程目录表（PDT）的上下文中，先用 `device_id` 查到设备上下文，再按 `process_id` 查进程上下文，由后者提供第一阶段的页表配置。如果设备交给客户机，宿主还可以配置第二阶段。这时第一阶段页表位于客户机物理地址空间，对页表项的读取也经过第二阶段，原理与前面的[虚拟机两阶段例题](#sv39-two-stage)相同。下面的例题保留两套独立的宿主第一阶段页表，便于直接观察设备身份对结果的影响。

两个设备都请求 IOVA `0x404035e8`，因此 Sv39 得到相同的三个索引 `1、2、3` 和页内偏移 `0x5e8`。每项 PTE 占 8 字节。A 的根表在 `0x81000000`，第一个 PTE 地址便是 `0x81000008`；它指向 `0x81001000`，所以第二个 PTE 在 `0x81001010`，最后查到 `0x81002018`。B 的索引完全相同，根表及后续页表却不同。

| 设备 | `PSCID` | 依次读取的 PTE 地址 | 叶子的映射 | 读请求结果 | 写请求结果 |
| --- | --- | --- | --- | --- | --- |
| A | 7 | `0x81000008`、`0x81001010`、`0x81002018` | `0x40123000`，只读 | `0x401235e8` | 写入权限检查失败 |
| B | 8 | `0x82000008`、`0x82001010`、`0x82002018` | `0x40567000`，可读写 | `0x405675e8` | `0x405675e8` |

A 的叶子低位为 `0x53`，即 `V/R/U/A` 置位；B 的叶子为 `0xd7`，另有 `W/D`。两者都允许题设中没有监管者权限的设备读。A 发出写请求时，IOMMU 虽然读到了目标页号，却在 `W` 检查处停止。对于本例的未翻译请求，IOMMU 让 I/O 桥终止有故障的事务，并可经[故障事件队列](#iommu-fault-queue)通知系统软件。

### 用 C 逐笔核对目录地址与 PTE 地址 {#iommu-device-model}

这个模型把 PTE 内存写成六条地址和值的记录。设备上下文只保留例题用到的页表根。遍历仍按三个真实索引计算每次读取的地址，从 PTE 中提取下一级页号，并在末级检查权限。四笔测试都从目录开始，等价于题设中没有可用的缓存记录。代码只处理例题里的三层 Sv39 和 4 KiB 叶子。

```c
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum { V = 1, R = 2, W = 4, X = 8, U = 16, A = 64, D = 128 };
#define PTE(page, flags) (((UINT64_C(page) >> 12) << 10) | (flags))

struct TableEntry { uint64_t address, value; };
static const struct TableEntry ptes[] = {
    {0x81000008, PTE(0x81001000, V)},
    {0x81001010, PTE(0x81002000, V)},
    {0x81002018, PTE(0x40123000, V | R | U | A)},
    {0x82000008, PTE(0x82001000, V)},
    {0x82001010, PTE(0x82002000, V)},
    {0x82002018, PTE(0x40567000, V | R | W | U | A | D)},
};

static uint64_t read_pte(uint64_t address)
{
    printf(" 0x%08" PRIx64, address);
    for (size_t i = 0; i < sizeof ptes / sizeof ptes[0]; ++i) {
        if (ptes[i].address == address) return ptes[i].value;
    }
    return 0;
}

static void translate(unsigned device, bool write)
{
    static const uint64_t roots[128] = {
        [0x12] = 0x81000000, [0x23] = 0x82000000,
    };
    const uint64_t iova = 0x404035e8;
    uint64_t table = roots[device];
    printf("dev=%02x %s DC=0x%08" PRIx64 " PTE:", device,
           write ? "write" : "read", UINT64_C(0x80000000) + device * 32);

    for (int level = 2; level >= 0; --level) {
        const uint64_t index = (iova >> (12 + 9 * level)) & 0x1ff;
        const uint64_t pte = read_pte(table + index * 8);
        if (!(pte & V) || ((pte & W) && !(pte & R))) abort();

        const uint64_t page = (pte >> 10) << 12;
        if (pte & (R | X)) {
            if (level != 0) abort();
            const unsigned required = U | A | (write ? W | D : R);
            if ((pte & required) == required) {
                printf(" -> SPA=0x%08" PRIx64 "\n", page | (iova & 0xfff));
            } else {
                puts(" -> permission denied");
            }
            return;
        }
        table = page;
    }
    abort();
}

int main(void)
{
    translate(0x12, false);
    translate(0x12, true);
    translate(0x23, false);
    translate(0x23, true);
    return 0;
}
```

```text
dev=12 read DC=0x80000240 PTE: 0x81000008 0x81001010 0x81002018 -> SPA=0x401235e8
dev=12 write DC=0x80000240 PTE: 0x81000008 0x81001010 0x81002018 -> permission denied
dev=23 read DC=0x80000460 PTE: 0x82000008 0x82001010 0x82002018 -> SPA=0x405675e8
dev=23 write DC=0x80000460 PTE: 0x82000008 0x82001010 0x82002018 -> SPA=0x405675e8
```

### 一条 DMA 写被拒绝，故障记录里能查到什么 {#iommu-fault-queue}

接着看设备 A 对 `0x404035e8` 的写请求。A 的 `device_id` 为 `0x12`，第一阶段叶子允许读，W 位为 0。IOMMU 因而拒绝这笔写事务。以下假定故障队列已启用，设备上下文允许报告这类故障，I/O 桥也向 IOMMU 提供了完整地址。软件随后可以从故障事件队列 **FQ** 取得一条记录。

#### 从队尾更新找到记录，再解释字段

FQ 是主存中的环形队列。寄存器 `fqb` 给出队列基址与槽数。每槽 32 字节，由四个 64 位字组成。IOMMU 写完一个槽再发布新队尾 `fqt`，驱动读完已发布的记录才推进队头 `fqh`。这两个寄存器保存**槽号**，换算地址时要乘 32。

设基址为 `0x83000000`，共有四槽，起初 `fqh = fqt = 3`。IOMMU 在槽 3 写入这笔写请求的故障记录，槽的首地址是 `0x83000060`。写好后队尾绕回 0，软件仍从队头 3 取记录。驱动读完并把队头也推进到 0，队列重新为空。

这条记录的第一个 64 位字为 `0x0000120c0000000f`。按字段截取后，可以把报告对应回上一题的请求。

| 字段 | 在记录中的位置 | 读数及含义 |
| --- | --- | --- |
| `CAUSE` | 首字的位 11 至 0 | 15，写入或原子读改写页错误 |
| `PV` | 首字的位 32 | 0，请求未携带有效进程号 |
| `TTYP` | 首字的位 39 至 34 | 3，未翻译的写入或原子读改写 |
| `DID` | 首字的位 63 至 40 | `0x12`，对应 A 的设备上下文 |
| `iotval` | 记录偏移 16 | `0x404035e8`，本例入站请求的 IOVA |

软件据此知道是哪一类请求、来自哪个设备、在哪一页发生错误。原因码 15 并没有给出具体是哪一个 PTE 位出错。要把这条报告归到 W 位，仍要结合前面对 A 的页表遍历。规范还允许某些平台在 `iotval` 中把页内偏移置零，这时只能依靠记录定位到页，无法确定故障字节。若是客户机页错误，`iotval2` 还有另一套用法，可进一步区分故障发生在目标访问还是第一阶段的隐式访存。

下面的 C11 代码读取题设给出的**静态快照**。本例选小端格式，只提取表中用到的字段，不读取设备寄存器。

```c
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>

static uint64_t read_le64(const uint8_t *bytes)
{
    uint64_t word = 0;
    for (unsigned i = 0; i < 8; ++i)
        word |= (uint64_t)bytes[i] << (8u * i);
    return word;
}

int main(void)
{
    const uint8_t record[32] = {
        [0] = 0x0f, [4] = 0x0c, [5] = 0x12,
        [16] = 0xe8, [17] = 0x35, [18] = 0x40, [19] = 0x40
    };
    const uint64_t header = read_le64(record);
    unsigned cause = (unsigned)(header & 0xfffu);
    unsigned pv = (unsigned)((header >> 32) & 1u);
    unsigned ttyp = (unsigned)((header >> 34) & 0x3fu);
    unsigned did = (unsigned)(header >> 40);
    printf("DID=0x%x CAUSE=%u TTYP=%u PV=%u IOVA=0x%" PRIx64 "\n",
           did, cause, ttyp, pv, read_le64(record + 16));
    return 0;
}
```

```text
DID=0x12 CAUSE=15 TTYP=3 PV=0 IOVA=0x404035e8
```

#### 队列放不下，记录与事务分别怎样处理

四个槽共用一对循环指针，其中一个位置必须留空，以区分满和空。因此最多排三条尚未读取的记录。若新故障出现时尾指针的下一格就是队头，IOMMU 会丢弃这条报告，置 `fqcsr.fqof`。若空间足够、写队列内存时却出现访问故障，会置 `fqcsr.fqmf`。任一错误位保持为 1 时，IOMMU 会丢弃后续故障记录。队列的写入失败和原 DMA 的权限失败发生在两条不同的路径。本例的越权写已经被拒绝，即使记录丢失，也不会由此获准。

::: details 练习｜软件刚读走一条，队列还会漏报吗

设四槽队列已有三条记录，`fqh=0`、`fqt=3`。下一条报告因队列满而丢失。软件随后读走槽 0，将队头推进到 1。若还没清除 `fqof`，再来一条报告会进队列吗？

不会。槽已经有余量，但 `fqof` 仍使故障记录生成停止。软件处理溢出并清除状态后，才有可能收到后续记录。已经丢弃的那条报告不会补回，因此日志中的记录条数也不能直接当作被拒绝的事务总数。
:::

### 撤销映射以后，旧请求何时才算结束 {#iommu-invalidation}

假设 B 发送完毕，系统要撤销 `PSCID=8` 的这个非全局映射，随后把物理页 `0x40567000` 交给另一个用途。页表中的有效位清除以后，下一次重新查表就会失败。但 IOMMU 的地址翻译缓存（IOATC）可能还保留旧的映射和写权限，因此系统还要在 IOMMU 的命令队列（CQ）提交 `IOTINVAL.VMA`。对本例可选 `GV=0`、`PSCV=1`、`AV=1`，范围限定在宿主的 `PSCID=8` 和含 `0x404035e8` 的 I/O 虚拟页。只改叶子项时，设备目录没有变；若修改的是设备上下文本身，则还要考虑面向设备目录缓存的 `IODIR.INVAL_DDT`。CPU 上的 `SFENCE.VMA` 用于 hart 的地址翻译同步，无法完成这里的 IOMMU 命令。

软件写入命令并推进队尾之后，IOMMU 从队头读取命令。**看到队头越过失效命令，只能知道它已被取走。** 软件可以在随后排入 `IOFENCE.C`，等队头越过这个栅栏，确认之前的失效操作已经完成。即使如此，还要确认设备已经结束对缓冲区的访问。`IOFENCE.C` 的 `PR/PW` 所覆盖的是 IOMMU 已处理的读写，到达 IOMMU 之前仍在互连中飞行的请求，需要靠设备的完成协议或相应互连机制处理。页能安全复用，依赖旧访问已经结束和旧翻译已经退出使用这两个条件。DMA 缓冲区的数据缓存可见性则由平台的一致性能力和 DMA API 另行处理。

::: details 练习｜只撤销 B 的映射，A 还能读吗

系统只把 B 的叶子项置为无效，并完成上面限定在 `PSCID=8` 的同步。设备 A 再读 `0x404035e8` 时，从哪个物理地址读？B 再发出同一读请求会怎样？

A 仍读 `0x401235e8`。它的上下文选择另一套页表，`PSCID=7` 也不在这次失效的范围里。B 若再发出同一请求，重新遍历会在 `0x82002018` 发现无效叶子，I/O 事务被终止。仅凭 IOVA 相同，无法知道另外一个设备的映射是否受影响。
:::

#### PCIe 设备也缓存了翻译，谁来清除 {#iommu-device-atc}

把上一题的设备 B 换成支持 PCIe ATS 的端点，仍撤销 IOVA `0x404035e8` 所在页到物理页 `0x40567000` 的映射。ATS（Address Translation Services）允许设备先向 IOMMU 请求翻译，再把结果放进自己的地址翻译缓存 **DevATC**。设备保存翻译和相应访问权限，之后可以用缓存的结果发起 DMA。IOMMU 也可能在自己的 **IOATC** 中保存这份翻译。现在撤销的是同一份页表映射，但两处硬件状态都可能依赖它。

<figure class="lesson-figure">
<a href="/microarch/riscv-iommu-placement.svg" aria-label="放大 IOMMU 与 PCIe 设备位置图"><img src="/microarch/riscv-iommu-placement.svg" alt="RISC-V SoC 示意图，PCIe 端点内有设备侧 ATC，端点经 Root Port 接入，IOMMU 位于主机侧的 I/O 桥接路径" width="820" height="472" style="background-color: white" loading="lazy" decoding="async"></a>
<figcaption>RISC-V IOMMU 规范的 SoC 示意。先找到 PCIe 端点和其中的 DevATC，再经 Root Port 找到主机侧 IOMMU。两处翻译缓存不在同一部件里。</figcaption>
</figure>

硬件可能用 IOATC 应答设备的新翻译请求。因此内核要先完成 IOMMU 内部的失效，再通知端点清除 DevATC，以免端点查回旧翻译。按规范可把这两个阶段各用一个命令队列栅栏分开。下表假定此前发出的 DMA 已按平台和设备协议完成，单独跟踪两处旧翻译。

| 看到的事件 | 能确认的状态 | 能否把旧页交出去 |
| --- | --- | --- |
| 第一条 `IOFENCE.C` 成功完成 | 之前的 `IOTINVAL.VMA` 已完成，IOATC 中对应的旧翻译已失效 | 还要等设备侧确认 |
| 队头已越过 `ATS.INVAL` | 这条设备侧失效命令已取走，设备响应可能还在路上 | 继续等第二条栅栏 |
| 第二条 `IOFENCE.C` 成功完成 | 这次设备侧失效已获有效完成响应 | 在题设的 DMA 完成条件下，可以交接 |
| 第二条栅栏仍在队头，`cqcsr.cmd_to=1` | 等设备侧失效完成时发生超时 | 缺少设备侧确认，继续保留旧页 |

`ATS.INVAL` 由 IOMMU 向目标 PCIe 功能发送失效请求。收到设备返回的有效完成响应后，后面的栅栏才能按正常路径完成。超时情形有独立的状态标记，队头停在报告超时的栅栏上，软件不能把它当作成功完成。在取得设备已无法继续使用旧翻译的可靠证据以前，旧页仍不能交给另一个用途。

下面的 C11 模型把三个条件分开。它只用题设中的事件状态决定能否交接，不访问命令队列或设备。前四行假定旧 DMA 已完成，最后一行再单独去掉这个前提。

```c
#include <stdbool.h>
#include <stdio.h>

enum AtsResult { PENDING, CONFIRMED, TIMED_OUT };

static bool can_reuse(bool ioatc_invalidated, enum AtsResult devatc,
                      bool dma_finished)
{
    return ioatc_invalidated && devatc == CONFIRMED && dma_finished;
}

static void show(const char *event, bool ioatc_invalidated,
                 enum AtsResult devatc, bool dma_finished)
{
    printf("%s: %s\n", event,
           can_reuse(ioatc_invalidated, devatc, dma_finished) ? "reuse" : "hold");
}

int main(void)
{
    show("IOATC pending", false, PENDING, true);
    show("ATS fetched", true, PENDING, true);
    show("ATS timed out", true, TIMED_OUT, true);
    show("ATS confirmed", true, CONFIRMED, true);
    show("ATS confirmed, DMA not drained", true, CONFIRMED, false);
    return 0;
}
```

```text
IOATC pending: hold
ATS fetched: hold
ATS timed out: hold
ATS confirmed: reuse
ATS confirmed, DMA not drained: hold
```

::: details 练习｜翻译都失效了，还有一笔旧 DMA 在互连里

两条栅栏都成功完成，但平台还没有确认旧 DMA 已经通过互连的相应排序点。能否把旧物理页分配给新的使用者？

不能。完成响应覆盖的是缓存中的翻译。已经发出的事务仍要按平台的 DMA 完成协议处理。`IOFENCE.C` 的 `PR/PW` 只对 IOMMU 已处理的请求提供规定的顺序，尚未到达 IOMMU 的事务需要平台另外确认。
:::

## 参考文献

- [RISC-V 特权规范，监管者内存管理栅栏与 ASID 回收](https://docs.riscv.org/reference/isa/priv/supervisor.html)

- [RISC-V International 特权规范 v20250508，第 12.1.11、12.2.1、12.3.2、12.4 节](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf)
- [RISC-V International 特权规范 v20250508，第 3.7 节，PMP 区间、权限和与分页的同步](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf#page=74)
- [RISC-V International 特权规范 v20250508，监管者页表遍历算法与 A/D 位原子更新](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf)
- [RISC-V International 特权规范 v20250508，第 21.5 节，两阶段地址翻译](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf#page=188) · [第 21.2 节，`htval` 中的客户机物理地址](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf#page=175)
- [RISC-V International 特权规范 v20250508，第 21.3.2 节，`HFENCE.VVMA` 与 `HFENCE.GVMA`](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf#page=183)
- 图 2 截取自该规范图 68，沿用原图的布局。[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- [OpenHW CVA6 的 MMU、TLB 以及 PTW 接口说明](https://docs.openhwgroup.org/projects/cva6-user-manual/03_cva6_design/MMU.html)
- [Intel 64 与 IA-32 架构软件开发手册，第 3A 卷 §5.10.3：Paging-Structure Caches](https://cdrdv2-public.intel.com/835781/325462-sdm-vol-1-2abcd-3abcd-4.pdf)
- 图 1 与图 3 来自 OpenHW CVA6 设计文档，本站补白底和留白并以灰度保存。[图与文档的源码版本](https://github.com/openhwfoundation/cva6/blob/742dc82a0c706e0a3bfb98b709fd3ee06d50d12a/docs/03_cva6_design/MMU.rst) · [对应源码库许可文本](/microarch/cva6-figure-license.txt)
- [Linux 的页表、TLB 和遍历缓存](https://docs.kernel.org/mm/page_tables.html)
- [Linux 内核对缓存与 TLB 同步接口的说明](https://docs.kernel.org/core-api/cachetlb.html)
- [Linux v6.12 的 x86 TLB 代数比较与部分失效](https://github.com/torvalds/linux/blob/v6.12/arch/x86/mm/tlb.c#L730-L827) · [按上下文和代数选择 ASID 槽](https://github.com/torvalds/linux/blob/v6.12/arch/x86/mm/tlb.c#L201-L235)
- [Linux v6.12 的 mprotect 页表更新](https://github.com/torvalds/linux/blob/v6.12/mm/mprotect.c) · [x86 PTE 失效判断](https://github.com/torvalds/linux/blob/v6.12/arch/x86/include/asm/tlbflush.h) · [x86 用户态页错误处理](https://github.com/torvalds/linux/blob/v6.12/arch/x86/mm/fault.c)
- [Intel 软件开发手册第 3A 卷，第 5.6.2、5.7 节，保护键、权限和页错误码](https://cdrdv2-public.intel.com/843856/253668-sdm-vol-3a-dec-24.pdf)
- [Linux 6.12 内核文档，x86-64 内存保护键与故障报告](https://docs.kernel.org/6.12/core-api/protection-keys.html) · [glibc 手册，键的分配、绑定和释放](https://sourceware.org/glibc/manual/2.41/html_node/Memory-Protection.html)
- [RISC-V International IOMMU 规范 v20250620，设备目录、设备上下文与翻译过程](https://docs.riscv.org/reference/iommu/v20250620/iommu_data_structures.html)。本文图 4 为该页图 7 原图，由 RISC-V International 发布，采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。
- [RISC-V International IOMMU 规范 v20250620，命令队列、翻译失效和完成栅栏](https://docs.riscv.org/reference/iommu/v20250620/iommu_in_memory_queues.html)
- RISC-V International IOMMU 规范 v20250620 的故障记录。[FQ 与记录格式](https://docs.riscv.org/reference/iommu/v20250620/iommu_in_memory_queues.html#faultevent-queue-fq) · [故障队列状态寄存器](https://docs.riscv.org/reference/iommu/v20250620/iommu_registers.html#fault-queue-csr-fqcsr)
- [RISC-V International IOMMU 规范 v20250620，设备侧翻译缓存的失效顺序](https://docs.riscv.org/reference/iommu/v20250620/iommu_sw_guidelines.html#device-address-translation-cache-invalidations)
- SoC 示意沿用 RISC-V International IOMMU 规范的图 5。[原图说明](https://docs.riscv.org/reference/iommu/v20250620/iommu_intro.html#placement-and-data-flow) · [CC BY 4.0 许可](https://creativecommons.org/licenses/by/4.0/)
- [Linux 6.12 内核文档，动态 DMA 映射与缓冲区生命周期](https://docs.kernel.org/6.12/core-api/dma-api-howto.html)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>上一篇</small><strong>预取器和数据缓存怎样握手</strong></span>](./microarch-02d-prefetch-rtl.md){.article-nav-card .article-nav-prev rel=prev}

[<span class="article-nav-text"><small>下一篇</small><strong>乱序执行怎样按程序顺序退休</strong></span>](./microarch-03-execution.md){.article-nav-card .article-nav-next rel=next}

</nav>
