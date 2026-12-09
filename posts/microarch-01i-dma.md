---
title: CPU 和设备怎样交接 DMA 缓冲区
description: 沿一轮收包追踪描述符、缓冲区所有权和缓存维护，复算 CPU 何时才能读到设备写入的数据。
date: '2026-12-01'
tags: [微架构安全, DMA, 缓存一致性, 内存顺序]
book: microarch-00-intro
---

驱动从完成描述符得知网卡写完了数据。此时 CPU 能否立即读取缓冲区，还取决于它手里是否有上一轮留下的缓存副本。先修是[写回与失效](./microarch-01f-coherence.md#mesi-upgrade)以及[生产者怎样发布数据](./microarch-01h-memory-order.md#coherence-release-acquire)。本篇把标志的发布顺序和缓冲区的副本交接分别走完。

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

## 描述符的顺序与缓冲区的交接

下面是 Linux 驱动接收路径的核心片段。题设的设备协议保证 `RX_CPU` 在数据和包长写出后才发布，同一个接收槽始终由一个 CPU 轮询。`slot->desc` 指向一致描述符，`slot->dma` 和 `slot->capacity` 来自初始化时检查成功的流式映射。`consume_packet()` 在返回前完成读取，不保留缓冲区指针；`RX_NOTIFY` 是题设设备的门铃值。

```c
static bool poll_slot(struct device *dev, struct rx_slot *slot,
                      void __iomem *doorbell)
{
    struct rx_desc *desc = slot->desc;

    /* Leave the buffer untouched while the device still owns the descriptor. */
    if (le32_to_cpu(READ_ONCE(desc->owner)) != RX_CPU)
        return false;

    /* Order descriptor and buffer reads after observing the device’s ownership handoff. */
    dma_rmb();
    unsigned int len = le32_to_cpu(READ_ONCE(desc->packet_len));
    if (len > 0 && len <= slot->capacity) {
        /* Make the streaming buffer accessible to the CPU before reading the payload. */
        dma_sync_single_for_cpu(dev, slot->dma, slot->capacity,
                                DMA_FROM_DEVICE);
        consume_packet(slot->buf, len);
        /* Finish CPU access before handing the streaming buffer back to the device. */
        dma_sync_single_for_device(dev, slot->dma, slot->capacity,
                                   DMA_FROM_DEVICE);
    }

    WRITE_ONCE(desc->packet_len, cpu_to_le32(0));
    /* Publish the reset fields before transferring ownership back to the device. */
    dma_wmb();
    WRITE_ONCE(desc->owner, cpu_to_le32(RX_DEVICE));
    writel(RX_NOTIFY, doorbell);
    return true;
}
```

`dma_rmb()` 排定 CPU 的观察顺序：先确认设备交还了描述符，再读取设备写的包长。它依赖设备按协议发布完成，单靠 CPU 栅栏无法补救设备提前报告。`dma_sync_single_for_cpu()` 对应表中的数据缓冲区交接，驱动在它之后才碰包数据。循环复用时，驱动结束 CPU 访问后再走面向设备的同步，然后重填描述符，并用 `dma_wmb()` 把字段更新排在交出所有权之前。描述符状态在一致内存里，门铃在 MMIO 中，门铃的顺序要看 `writel()` 等 I/O 接口的保证。异常包长的分支跳过 CPU 对缓冲区的访问，因此这轮只处理描述符。驱动卸载或释放缓冲区时，还要确保设备停止访问，再解除流式映射。

### 用 C 复算何时会读到上一包

下面把物理行简化成其中一个字节。`read_cpu()` 在缓存有效时使用缓存的值，否则重新取数。程序依次比较直接读、完成后同步、过早同步并读取，以及在设备完成后补做同步。最后一种情形复算 CPU 在设备持有缓冲区期间已投机装入旧副本时会发生什么。本模型用一次读取模拟旧行装入，驱动仍须按所有权规则访问。它只复算上面的缓存状态，函数调用顺序由题设给定。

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
    /* On a cache miss, fetch the current memory byte and cache it. */
    if (!line->valid) {
        line->cached = line->memory;
        line->valid = true;
    }
    return line->cached;
}

static void sync_for_cpu(struct Line *line)
{
    /* This model only invalidates a clean cached copy; it does not simulate dirty lines. */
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
    /* A noncoherent device updates memory without invalidating the cached byte. */
    early.memory = 0x42;
    printf("sync and read early:   0x%02x\n", read_cpu(&early));

    /* Start from the same timing, then synchronize once the device is done. */
    struct Line resynced = direct;
    resynced.memory = 0x11;
    sync_for_cpu(&resynced);
    (void)read_cpu(&resynced);
    resynced.memory = 0x42;
    sync_for_cpu(&resynced);
    printf("sync again after done: 0x%02x\n", read_cpu(&resynced));
    return 0;
}
```

```text
complete, no sync:     0x11
complete, then sync:   0x42
sync and read early:   0x11
sync again after done: 0x42
```

第三行里，第一次 CPU 读取发生在设备写入之前，把 `0x11` 又装回了缓存。设备后来写入 `0x42`，仍没有使它失效。第四行在设备完成后再次清除有效位。下一次 CPU 加载时必须重新取数，读到 0x42。这里能判断结果的依据是同步时的副本状态和设备写入的时刻。诊断真实驱动时，先查三件事：设备拿到的地址是否经 [IOMMU](./microarch-02b-iommu.md#iommu-device-translation) 指向正确页面，设备是否已经完成本轮写入，以及 CPU 的后续读取是否从正确副本取数。改变任一个条件，都可能让 CPU 看不到本轮收到的数据。

::: details 练习｜把描述符和缓冲区都改成一致分配

假定网卡仍按原顺序写数据并交还描述符，且数据缓冲区也改为 `dma_alloc_coherent()` 分配。哪一步可以去掉，哪一步仍有关？

数据缓冲区可直接依靠一致映射的可见性保证，因此不再使用流式映射的 `dma_sync_single_for_cpu()` 和 `dma_sync_single_for_device()`。观察所有权后再读包长和数据的顺序依然有约束，所以仍需按设备协议使用 `dma_rmb()`。设备也必须先写完数据，再交还所有权。
:::

## 交给网卡前写回，收回来后为什么要失效 {#coherence-dma-zicbom}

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
cbo.clean (a0)  # 把第一块的脏数据送到共同可见点
cbo.clean (t0)  # 最后 36 个包字节也占用整块维护范围

# 收到设备完成后，a0 仍为原缓冲区起点
addi t0, a0, 64
cbo.inval (a0)  # 设备完成后丢弃第一块的旧副本
cbo.inval (t0)  # 第二块也必须在重新加载前失效
```

::: details 练习｜交给设备前改做 flush，完成后还需要处理吗

把前两次 `clean` 换成 `flush`，是否可以省掉设备完成后的失效？

如果平台允许 CPU 在设备持有期间推测读入该块，先失效也只能撤销当时的副本。网卡写入前，CPU 仍可能重新缓存旧值。设备完成后再按平台规则同步，才能处理这段时间新装入的旧副本。
:::

## 参考文献

- [Linux 6.12 动态 DMA 映射指南，收包缓冲区的流式映射与重复使用](https://docs.kernel.org/6.12/core-api/dma-api-howto.html)
- [Linux 6.12 DMA API，一致内存、方向和边界对齐](https://docs.kernel.org/6.12/core-api/dma-api.html)
- [Linux 6.12 内存屏障文档，DMA 描述符所有权和 MMIO 门铃](https://docs.kernel.org/6.12/core-api/wrappers/memory-barriers.html)
- [RISC-V 非特权规范，Zicbom 的缓存块维护操作](https://docs.riscv.org/reference/isa/unpriv/cmo.html) · [Linux v6.12 RISC-V 非一致 DMA 的同步实现](https://github.com/torvalds/linux/blob/v6.12/arch/riscv/mm/dma-noncoherent.c)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>上一篇</small><strong>内存顺序与取指同步</strong></span>](./microarch-01h-memory-order.md){.article-nav-card .article-nav-prev rel=prev}

[<span class="article-nav-text"><small>下一篇</small><strong>硬件预取器怎样工作</strong></span>](./microarch-02-prefetch.md){.article-nav-card .article-nav-next rel=next}

</nav>
