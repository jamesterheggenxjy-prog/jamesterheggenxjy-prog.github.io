---
title: 内存顺序与取指同步
description: 用双核读取、数据发布和指令更新的例题，推导内存访问和取指各需要什么顺序。
date: '2026-12-01'
tags: [微架构安全, 内存顺序, RISC-V, 同步]
book: microarch-00-intro
---

读完[缓存一致性](./microarch-01f-coherence.md#coherence-problem)，我们能解释同一个地址的写权限如何交接。这里改用两个地址，分别保存数据和标志。先推导两个核心可能读到什么，再加入同步约束。最后把消费者换成取指单元，看看它需要哪一个同步接口。

## 发布数据时还需要什么顺序 {#coherence-vs-consistency}

缓存一致性主要回答“同一份数据的多个缓存副本怎样保持可解释”，并为同一地址上的写入确定一致的顺序。内存顺序则回答“程序对不同地址的读写，其他核心可以按什么顺序观察”。一个核心先写数据，再写就绪标志；另一个核心读到标志，并不只靠两条缓存行各自正确，就能推出它也一定读到新数据。还需要符合语言和 ISA 规定的同步关系。

## 两个地址都一致，为什么还会读到两个旧值 {#coherence-store-buffering}

先用一个存储缓冲（store buffer）例子把两种规则分开。令 `x`、`y` 初始都为 0，分别放在不同缓存行，两个 hart 执行以下代码。`sw` 和 `lw` 都访问自然对齐的 32 位普通内存。

```asm
# 约定 s0 = &x，s1 = &y；x、y 初值均为 0。
# Hart 0                         # Hart 1
li   t0, 1                       li   t0, 1
sw   t0, 0(s0)                   sw   t0, 0(s1)  # 各写一个不同地址
lw   t1, 0(s1)                   lw   t1, 0(s0)  # 各读对方写入的地址
# 观察 t1：Hart 0 得到 r0，Hart 1 得到 r1。
```

一种可能的结果是 `r0 = 0`、`r1 = 0`。要沿每个 hart 自己的请求状态理解它：Hart 0 的存储先执行，地址、数据和有效状态进入本地的存储队列，但还没有对 Hart 1 可见；随后对 `y` 的加载与这笔 `x` 存储地址不同，不能从它转发，于是可以先从缓存层次读到旧值 0。Hart 1 同理，暂存对 `y` 的写入，同时从 `x` 读到 0。等两笔存储之后都取得一致性写权并传播，`x`、`y` 最终各自变成 1。

这个结果没有让同一个地址出现相互矛盾的版本。对 `x` 而言，Hart 1 在新存储对它可见以前读到 0，之后新值 1 才传播；`y` 也一样。每个地址都可以有一致的写入次序。问题出在程序把 `x` 和 `y` 两个地址上的事件合起来解释：源码先写再读，两个 hart 却都在对方写入可见以前完成了读取。RVWMO 允许这种 store-buffering 结果，因为普通写后接不同地址的普通读，并不自动形成跨地址的全局先后关系。

对照同地址的情况。若 Hart 0 改成先写 `x`、紧接着读 `x`，本 hart 的加载可以从仍在存储队列里的较新写入转发 1，不必等它先写入缓存；其他 hart 此时仍可能读到旧值。存储队列因此同时服务两种需求：尽早把已提交的写向一致性系统发送，以及让本 hart 后续的重叠加载取得正确的最新字节。转发说明本地加载拿到哪个值，并不表示这笔写已经对其他 hart 全局可见。BOOM 的队列字段和字节掩码见[加载怎样从存储队列拿到数据](./microarch-03d-load-store.md#lsu-entries)。

## 加了栅栏以后，怎样证明某个结果不能出现 {#coherence-fence-order}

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

先固定目标读数为 (0,0)，只保留 Hart 0 的栅栏。Ry 必须在 Wy 之前，Rx 必须在 Wx 之前，再加上 Wx 在 Ry 之前，四个事件只能排成 Rx、Wx、Ry、Wy。因此表中这一格是 1。两边都保留栅栏时，多出 Wy 在 Rx 之前的约束，这唯一一条路径也被剪掉，于是该格变成 0。下面的程序另把读到 1 的情况一并计数。

~~~c
#include <stdbool.h>
#include <stdio.h>

enum operation { WX, RY, WY, RX, OP_COUNT };

static void enumerate(unsigned used, int x, int y, int r0, int r1,
                      bool fence0, bool fence1, unsigned counts[2][2])
{
    /* Count a result only after every operation has been placed exactly once. */
    if (used == (1u << OP_COUNT) - 1u) {
        ++counts[r0][r1];
        return;
    }

    for (int op = 0; op < OP_COUNT; ++op) {
        unsigned bit = 1u << op;
        if (used & bit)
            continue;
        /* A fenced read cannot be placed until that hart’s write is in the order. */
        if (op == RY && fence0 && !(used & (1u << WX)))
            continue;
        if (op == RX && fence1 && !(used & (1u << WY)))
            continue;

        /* Pass the updated memory state and any captured load value into this branch. */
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

## 生产者写完数据以后怎样发布 {#coherence-release-acquire}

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
    /* Write the payload before publishing the flag. */
    atomic_store_explicit(&payload, 42, memory_order_relaxed);
    /* This release publishes the earlier payload write to the acquiring reader. */
    atomic_store_explicit(&ready, 1, memory_order_release);
    return NULL;
}

static void *consumer(void *unused)
{
    (void)unused;
    /* Only the load reading 1 can synchronize with the producer’s release. */
    while (atomic_load_explicit(&ready, memory_order_acquire) == 0) {
    }
    /* The flag already provides the required ordering for this relaxed load. */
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

## 写入新指令以后，取指端什么时候能看到 {#coherence-fence-i}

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

### 没收到远端通知的核心，何时补做取指同步 {#coherence-icache-migration}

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
    /* Represent the local instruction synchronization by making the new version fetchable. */
    mm->fetch[hart] = mm->instruction_memory;
}

static void enter_address_space(struct AddressSpace *mm, unsigned hart)
{
    unsigned bit = 1u << hart;
    /* A pending bit causes local synchronization when this hart enters the address space. */
    if (mm->stale & bit) {
        mm->stale &= ~bit;
        synchronize(mm, hart);
    }
}

int main(void)
{
    /* Start with all three harts marked and all three fetch paths holding the old version. */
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

## 参考文献

- [Sorin、Hill、Wood 的《内存一致性与缓存一致性入门》，第 2 章的一致性规则、第 6 章的 MOESI 状态与第 8.4 节的 MOSI 目录事务](https://pages.cs.wisc.edu/~markhill/papers/primer2020_2nd_edition.pdf)
- [C11 草案 N1570：原子操作与内存顺序](https://www.open-std.org/jtc1/sc22/wg14/www/docs/n1570.pdf)
- [RISC-V RVWMO 解释材料：存储缓冲转发与允许的 litmus 结果](https://docs.riscv.org/reference/isa/v20260120/unpriv/mm-eplan.html)
- [RISC-V 的 RVWMO 内存顺序模型](https://docs.riscv.org/reference/isa/unpriv/rvwmo.html)
- [RISC-V Zifencei，数据存储和后续取指的同步](https://docs.riscv.org/reference/isa/unpriv/zifencei.html)
- [Linux v6.12 RISC-V 指令缓存同步的系统调用入口](https://github.com/torvalds/linux/blob/v6.12/arch/riscv/kernel/sys_riscv.c) · [按地址空间分派](https://github.com/torvalds/linux/blob/v6.12/arch/riscv/mm/cacheflush.c) · [切入时补做同步](https://github.com/torvalds/linux/blob/v6.12/arch/riscv/mm/context.c)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>上一篇</small><strong>两个线程改不同字段，为什么缓存行还会来回传</strong></span>](./microarch-01g-false-sharing.md){.article-nav-card .article-nav-prev rel=prev}

[<span class="article-nav-text"><small>下一篇</small><strong>CPU 和设备怎样交接 DMA 缓冲区</strong></span>](./microarch-01i-dma.md){.article-nav-card .article-nav-next rel=next}

</nav>
