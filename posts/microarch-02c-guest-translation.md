---
title: 虚拟机怎样做两阶段地址翻译
description: 沿一次客户机加载手算两阶段页表遍历，再用 C 核对表项读取、客户机页错误和旧翻译失效。
date: '2026-12-01'
tags: [微架构安全, 地址翻译, TLB, 页表, RISC-V]
book: microarch-00-intro
---

一条加载指令在虚拟机里执行时，客户机页表给出的物理地址仍属于客户机。处理器还要用虚拟机监控器配置的第二套页表，才能找到实际的内存。第二套页表也参与读取第一套页表的表项。沿同一条加载算清这两类翻译，就能解释为什么一次加载会读十几项页表，以及故障地址为什么有时指向页表本身。

先修是 [Sv39 三级页表怎样遍历](./microarch-02a-translation.md#sv39-walk)和[修改页表后怎样同步 TLB](./microarch-02a-translation.md#sv39-fence)。

## 两套页表分别翻译什么 {#sv39-two-stage}

在一台 RISC-V 虚拟机中执行 `lw a0, 0(a1)`，令 `a1 = 0x404035e8`，读取四个字节。客户机操作系统负责第一段映射，虚拟机监控器负责第二段。RISC-V H 扩展把这两段分别称为 VS 阶段和 G 阶段。

| 阶段 | 输入 | 根表位置由谁给出 | 输出 |
| --- | --- | --- | --- |
| VS 阶段，Sv39 | 客户机虚拟地址（GVA） | `vsatp` 给出根表的客户机物理页号，带客户机的 ASID | 客户机物理地址（GPA） |
| G 阶段，Sv39x4 | 客户机物理地址（GPA） | `hgatp` 给出根表的监管者物理页号，并标识 VMID | 监管者物理地址（SPA），用于实际内存访问 |

客户机使用 Sv39 三级页表，其中 `0x90000`、`0x94000`、`0x98000` 都是 GPA。遍历器每次想读一项 VS 阶段的 PTE，必须先把这个表项的 GPA 交给 G 阶段，拿到实际的 SPA。VS 阶段走到叶子后，得到的目标 GPA 还要再做一次 G 阶段翻译。G 页表本身已经用 SPA 寻址，读它的表项无需再套一层翻译。

## 从客户机的第一项 PTE 算到内存 {#sv39-stage-g}

沿用单阶段例题的三级页表。虚拟地址的索引依次是 1、2、3，页内偏移为 `0x5e8`。VS 根表设在 GPA `0x90000`，根项指向 `0x94000`，中间项指向 `0x98000`，叶子指向客户机数据页 `0x123000`。每项长 8 字节，所以三次查表先后使用表基址加 8、16 和 24。

Sv39x4 的名字里的 `x4` 指根表有四倍的表项。原 Sv39 的最高索引是 9 位，Sv39x4 用 11 位，也就是 GPA 的位 40 至 30。根表有 2048 项，每项 8 字节，基址须对齐到 16 KiB。下面两级仍各用 9 位索引，页内偏移仍是 12 位。题设 `hgatp` 指向 SPA `0x80000000` 的根表，根表第 0 项指向 `0x80004000`，中间表第 0 项指向 `0x80005000`。这三个页表地址都处在监管者物理地址空间。

令 G 阶段把本例用到的四个 4 KiB 页分别映到对应的 `GPA + 0x40000000`。所有用到的叶子都已设置 A 位，并允许本题的加载。第一次 VS 查表需要读 GPA `0x90008`。它的 G 索引是 0、0、`0x90`，页内偏移为 8。因此 G 阶段依次读 `0x80000000`、`0x80004000`、`0x80005000 + 0x90 × 8 = 0x80005480`。最后一项给出物理页号 `0x40090`，取得 SPA `0x40090008`。直到这时，才能从该位置读回 VS 根表项中的 `0x25001`。

读完根表项之后，第一个 G 翻译的工作就结束了。右移 10 位提取 VS 根表项的页号，0x25001 得到 0x94。这个页号属于客户机，所以第二次 VS 查表从 GPA 0x94000 加 16，得到 GPA 0x94010。再把它交给 G 阶段，得到 SPA 0x40094010，才能读出 VS 中间表项。如此交替，直到第三项给出客户机数据页。把 G 阶段的返回地址当作下一张客户机页表的基址，会在这里走错地址空间。

| 为什么需要这次 G 翻译 | 要翻译的 GPA | G 阶段最后读的 PTE 地址 | 得到的 SPA |
| --- | --- | --- | --- |
| 取 VS 根表项 | `0x90008` | `0x80005480` | `0x40090008` |
| 取 VS 中间表项 | `0x94010` | `0x800054a0` | `0x40094010` |
| 取 VS 叶子项 | `0x98018` | `0x800054c0` | `0x40098018` |
| 取原加载的数据 | `0x1235e8` | `0x80005918` | `0x401235e8` |

若 TLB 和遍历器都不能复用任何翻译或中间结果，这个模型共读 `4 × 3 = 12` 项 G 阶段 PTE，另读 3 项 VS 阶段 PTE，一共 15 次表项读取，最后才有原来的数据加载。这里数的是翻译过程中发出的表项读取，普通缓存可能已存有这些字节。尤其表中四次 G 翻译都经过相同的上两级，遍历缓存若能复用这些结果，就无需读足 12 次 G 阶段 PTE。合并保存最终翻译的 TLB 还可以在后续命中时跳过这条遍历路径。不同虚拟机可以把同一个客户机虚拟地址映到不同内存，图 1 中的 VMID 正是用来区分这类翻译上下文的字段之一。

<figure class="lesson-figure" style="max-width: 819px">
<a href="/microarch/cva6-tlb-entry.png"><img src="/microarch/cva6-tlb-entry.png" alt="CVA6 TLB 表项分为匹配字段和内容字段，包括 ASID、VPN、页级、PPN 及 PTE 标志" width="819" height="414" loading="lazy" decoding="async"></a>
<figcaption>图 1　CVA6 的 TLB 表项。Tag 一侧保存 VMID 和翻译阶段等匹配信息。</figcaption>
</figure>

::: details 练习｜只把 G 阶段换成一张 2 MiB 大页

保留客户机的三层页表，只把 G 阶段的中间表第 0 项改为 2 MiB 叶子，从 GPA `0x0` 映射到 SPA `0x40000000`。假设所有条件仍允许加载且没有翻译复用，最终取数地址和表项读取次数各是多少？

四个 GPA 都小于 `0x200000`。G 阶段现在每次读两项就停止，把 GPA 的低 21 位加到对齐的物理基址。最终地址仍为 `0x401235e8`，表项读取变为 `4 × 2 + 3 = 11` 次。改变的是每次第二阶段遍历的深度，客户机的三个表项依旧需要读取。
:::

## 同一条加载，中途和最后都可能报客户机页错误 {#sv39-guest-fault}

G 阶段也检查叶子 PTE 的读写执行权限，而且检查 U 位时，一律把访问当作用户级，包括那三次由 VS 遍历器发起的 PTE 读取。表中 G 阶段的可读叶子因此还须允许这一访问级别。现在把 GPA `0x98000` 对应的 G 叶子 U 位清零，前三次查表中的最后一次会在 G 阶段失败，连 VS 的叶子项都读不到。若改为清除 GPA `0x123000` 对应的 G 叶子的 U 位，则 VS 阶段已经给出 `0x1235e8`，失败发生在原数据加载的 G 翻译。

这两种情形都属于加载客户机页错误。若陷阱到达 HS 模式，且平台为这次陷阱提供相应地址，`htval` 报告失败 GPA 右移两位的值。第一种失败的 GPA 是 VS 页表项地址 `0x98018`，右移得 `0x26006`。第二种才是数据地址 `0x1235e8`，右移得 `0x48d7a`。据此读错误记录时，要先判断失败的是一笔隐式页表读取，还是程序发起的数据读取。

## 监控器改了第二阶段映射，哪些旧翻译要失效 {#sv39-hfence}

沿用 `0x404035e8 → 0x1235e8 → 0x401235e8`。设这条翻译属于 VMID 7，客户机还给同一个物理页安排了另一个虚拟地址。虚拟机监控器现在把 VMID 7 的 GPA 页 `0x123000` 改映到 SPA 页 `0x40345000`，各份 VS 页表保持原样。下表假定这些地址在同一个 hart 上都曾被访问过，且硬件可能还记得它们的最终翻译。

| VMID | 客户机虚拟地址 | 中间得到的 GPA | 本次 G 页表更新后的结果 |
| ---: | --- | --- | --- |
| 7 | `0x404035e8` | `0x1235e8` | 从 `0x401235e8` 改为 `0x403455e8` |
| 7 | `0x404075e8` | `0x1235e8` | 同样改为 `0x403455e8` |
| 7 | `0x404045e8` | `0x1245e8` | 仍是 `0x401245e8` |
| 8 | `0x404035e8` | `0x1235e8` | 仍是 `0x501235e8` |

改动来自 G 页表，因此监控器执行 `HFENCE.GVMA`。给 `rs1` 的是 GPA 右移两位，本题可用 `0x123000 >> 2 = 0x48c00`。给 `rs2` 的是 VMID 7。这里说的是两个通用寄存器中的**值**。在指令编码中把某个操作数指定为 `x0`，才表示对应范围不作限制，例如 `HFENCE.GVMA x0, t1` 对 `t1` 指定的 VMID 使用全地址范围。

若硬件分开缓存两阶段结果，前两行仍可保留各自的 GVA 到 GPA 翻译，但两次访问最后都会查到同一个已修改的 G 条目，其旧结果必须失效。若硬件缓存从 GVA 到 SPA 的最终结果，前两行都须撤掉，不能只撤第一条虚拟地址。要精确筛出这两条，最终翻译条目得保留足够多的 GPA 信息。规范也允许硬件把同一 VMID 的翻译都清掉，甚至做范围更大的失效。因此第三、四行映射没有发生改变，但软件不能假定它们的旧条目一定还会命中。

与前面的[跨 hart 页表同步](./microarch-02a-translation.md#sv39-shootdown)一样，本地栅栏只约束本 hart。若虚拟机还在另一个 hart 上运行，监控器应让相关 hart 也观察到新的页表写入并完成同步。要把旧物理页交给新的使用者，必须等相关旧翻译都无法再被使用。

::: details 练习｜改的是客户机自己的一个虚拟地址

保持表中更新后的 G 页表，这一次由监控器更新 VMID 7、ASID 3 的 VS 叶子。只让非全局地址 `0x404035e8` 改映到 GPA `0x1245e8`，另一个虚拟地址 `0x404075e8` 仍指向原页。该用哪条同步指令？两笔加载的新结果分别是什么？

在 `hgatp.VMID` 为 7 的上下文执行 `HFENCE.VVMA`，地址操作数给 `0x404035e8`，ASID 操作数给 3。这次同步的对象是 VS 页表，所以地址无需像 `HFENCE.GVMA` 那样右移。前一笔按新的 GPA 取 `0x401245e8`，后一笔仍按原 GPA 取 `0x403455e8`。两条虚拟地址是否经过同一个 G 页表项，由它们当前各自的 VS 映射决定。
:::

## 用 C 逐笔数出两阶段的表项读取 {#sv39-two-stage-model}

下面的 C11 模型把两套页表都放在同一份以 SPA 寻址的表项数组里。`translate_g` 从 `hgatp` 指定的根表向下走，读取 G 阶段表项。`load_guest` 从 `vsatp` 指定的客户机根表开始，每次先算出表项的 GPA，再调用 `translate_g`，最后按它返回的 SPA 读取 VS 表项。读完 VS 叶子，程序用同一个函数翻译目标数据的 GPA。两类读取分别计数。模型只处理题设中的已对齐四字节加载、已设置的 A 位和合法的上级指针。VS 叶子按客户机用户态的数据读取判断；表中的 G 叶子也允许用户级读。程序省略翻译缓存和未用到的权限组合。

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

/* Store both stages’ PTEs at their actual addresses in supervisor physical memory. */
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
        /* Only the Sv39x4 root takes an 11-bit index. The two lower levels take nine bits. */
        unsigned mask = level == 2 ? 0x7ff : 0x1ff;
        uint64_t address = base + ((gpa >> shift) & mask) * 8;
        uint64_t pte = read_pte(address);
        /* Count even the PTE read that discovers a denied mapping. */
        ++walk->g_reads;
        /* Replace the middle pointer with a 2 MiB leaf in the alternate run. */
        if (walk->big_g_page && address == 0x80004000)
            pte = PTE(0x40000, READABLE);
        if (!(pte & V))
            break;
        base = (pte >> 10) << 12;
        if (pte & R) {
            if (!walk->big_g_page && (gpa >> 12) == walk->deny_g_ppn)
                pte &= ~(uint64_t)U;
            /* Here G-stage checks U even when the access is an implicit VS PTE read. */
            if ((pte & READABLE) != READABLE)
                break;
            /* The leaf level sets the offset width: 12 bits for 4 KiB, 21 bits for 2 MiB. */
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
        /* Translate the address of this VS PTE before reading its bytes. */
        uint64_t spa = translate_g(walk, gpa);
        if (spa == 0)
            return 0;
        /* A rejected G-stage translation never reaches the corresponding VS read. */
        ++walk->vs_reads;
        uint64_t pte = read_pte(spa);
        if (!(pte & V))
            return 0;
        base = (pte >> 10) << 12;
        /* The final VS result is the data GPA; it still needs its own G translation. */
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
    run("deny VS middle read", (struct Walk){.deny_g_ppn = 0x94});
    run("deny VS leaf read", (struct Walk){.deny_g_ppn = 0x98});
    run("deny data read", (struct Walk){.deny_g_ppn = 0x123});
    return 0;
}
```

```text
4 KiB: G=12 VS=3 SPA=0x401235e8
2 MiB: G=8 VS=3 SPA=0x401235e8
deny VS middle read: G=6 VS=1 fault GPA=0x94010 htval=0x25004
deny VS leaf read: G=9 VS=2 fault GPA=0x98018 htval=0x26006
deny data read: G=12 VS=3 fault GPA=0x1235e8 htval=0x48d7a
```

`g_reads` 在每次读取 G 阶段表项时累加，包括读到拒绝访问的叶子。`vs_reads` 等 G 阶段返回可以访问的地址才累加。把拒绝位置从末级移到中间一级时，第一笔 VS 根表读取照常完成。第二笔只读了三个 G 表项，并未读到 VS 中间表项。因此 `G=6`、`VS=1`，故障地址是 `0x94010`。原加载想读的是 `0x404035e8`，此时还没有算出它的最终取数地址。

程序把故障 GPA 右移两位，打印平台提供该地址时的 `htval`。按 H 扩展，陷入 HS 模式时也允许 `htval` 为 0。若实现报告了本例这种隐式读取的非零故障 GPA，应结合 `htinst` 区分是 VS 表项读取还是原指令的访存。日志只有 `htval=0` 时，不能反推出访问的是 GPA 0。

第四行只完成两次 VS 表项读取，因为第三项对应的 GPA 在 G 阶段就失败了。第五行已经完成全部 15 次表项读取，最后一次 G 权限检查仍能阻止实际数据加载。程序打印的是翻译地址和题设有地址报告时的 `htval`，并未模拟取数和异常交付的周期。

## 参考文献

- [RISC-V International 特权规范 v20250508，第 21.5 节，两阶段地址翻译](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf#page=188) · [第 21.2 节，`htval` 中的客户机物理地址](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf#page=175)
- [RISC-V International H 扩展 v20250508，客户机页错误与 `htval`、`htinst` 的报告规则](https://docs.riscv.org/reference/isa/v20250508/priv/hypervisor.html)
- [RISC-V International 特权规范 v20250508，第 21.3.2 节，`HFENCE.VVMA` 与 `HFENCE.GVMA`](https://docs.riscv.org/reference/isa/v20250508/_attachments/riscv-privileged.pdf#page=183)
- 图 1 来自 OpenHW CVA6 设计文档，本站补白底和留白并以灰度保存。[图与文档的源码版本](https://github.com/openhwfoundation/cva6/blob/742dc82a0c706e0a3bfb98b709fd3ee06d50d12a/docs/03_cva6_design/MMU.rst) · [对应源码库许可文本](/microarch/cva6-figure-license.txt)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>上一篇</small><strong>处理器怎样用页表和 TLB 翻译地址</strong></span>](./microarch-02a-translation.md){.article-nav-card .article-nav-prev rel=prev}

[<span class="article-nav-text"><small>下一篇</small><strong>设备怎样用 IOMMU 翻译 DMA 地址</strong></span>](./microarch-02b-iommu.md){.article-nav-card .article-nav-next rel=next}

</nav>
