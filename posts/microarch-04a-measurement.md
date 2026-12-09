---
title: 用计时和计数器分析访存
description: 用相同的求和循环比较访问顺序，分别测程序整体和求和区间，再对照 PMU 事件与复用时间。
date: '2026-11-25'
tags: [微架构安全, 测量方法, PMU, 缓存, TLB]
book: microarch-00-intro
---

同一个数组求和程序，顺序版本比乱序版本快。两者读过同样的元素并算出了同样的和。差值可能来自缓存命中，也可能来自预取、页表遍历或发出的请求能否重叠。本文追问一件具体的事：**一组时间和计数，究竟可以把差异归因到哪一步？**

贯穿全文的是同一个只处理公开数据的求和程序。给它两份索引，让它按不同顺序读同一批数据。代码可以直接运行，后面的数值表是用来复算的题设。先修知识是[缓存时序](./microarch-01a-mshr.md)、[硬件预取](./microarch-02-prefetch.md#prefetch-feedback)和 [TLB](./microarch-02a-translation.md#sv39-tlb)。

[[toc]]

## 固定求和循环，只换索引顺序 {#pmu-workload}

直接比较 `sum += data[i]` 和 `sum += data[order[i]]`，会同时改变访问顺序与循环指令。前者还能更容易被编译器转换成向量加载。这里把两种输入都交给 `sum_pass`。它每轮先读 `order[i]`，再用读到的索引访问 `data`。两个版本都顺序扫描索引数组。变化的是第二次加载的地址序列。

将第一段保存为 `sum_kernel.c`。它是两个版本共同的求和循环。

```c
#include <stddef.h>
#include <stdint.h>

uint64_t sum_pass(const uint32_t *data, const uint32_t *order, size_t count)
{
    uint64_t sum = 0;
    for (size_t i = 0; i < count; ++i) {
        /* Load an index first, then use it to address the data array. */
        sum += data[order[i]];
    }
    return sum;
}
```

将下一段保存为 `main.c`。两种模式都准备同一份数据、递增索引和打乱后的索引。打乱使用固定种子，从末尾开始逐项交换，因此最终每个下标仍恰好出现一次。

```c
#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif

#include <inttypes.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <time.h>
#endif

enum { COUNT = 1 << 20, PASSES = 24 };
static uint32_t data[COUNT];
static uint32_t ordered[COUNT];
static uint32_t shuffled[COUNT];

uint64_t sum_pass(const uint32_t *data, const uint32_t *order, size_t count);

static uint32_t next_number(uint32_t *state)
{
    uint32_t x = *state;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *state = x;
    return x;
}

static double seconds_now(void)
{
#ifdef _WIN32
    static LARGE_INTEGER frequency;
    LARGE_INTEGER counter;
    if ((frequency.QuadPart == 0 && !QueryPerformanceFrequency(&frequency)) ||
        !QueryPerformanceCounter(&counter)) {
        fputs("Performance counter unavailable\n", stderr);
        exit(EXIT_FAILURE);
    }
    return (double)counter.QuadPart / (double)frequency.QuadPart;
#else
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) {
        perror("clock_gettime");
        exit(EXIT_FAILURE);
    }
    return (double)now.tv_sec + (double)now.tv_nsec / 1000000000.0;
#endif
}

#ifdef WINDOW_PMU
void pmu_prepare(void);
void pmu_start(void);
void pmu_stop(void);
void pmu_report(void);
#endif

int main(int argc, char **argv)
{
    if (argc != 2 ||
        (strcmp(argv[1], "seq") != 0 && strcmp(argv[1], "shuffle") != 0)) {
        fprintf(stderr, "usage: %s seq|shuffle\n", argv[0]);
        return 2;
    }

    for (uint32_t i = 0; i < COUNT; ++i) {
        data[i] = i;
        ordered[i] = i;
        shuffled[i] = i;
    }
    /* Use a reproducible permutation without changing which values are visited. */
    uint32_t seed = 0x12345678u;
    for (uint32_t i = COUNT - 1; i > 0; --i) {
        uint32_t j = next_number(&seed) % (i + 1);
        uint32_t temporary = shuffled[i];
        shuffled[i] = shuffled[j];
        shuffled[j] = temporary;
    }

    /* Both modes use the same loop and input values; only the index order differs. */
    const uint32_t *order = strcmp(argv[1], "seq") == 0 ? ordered : shuffled;
#ifdef WINDOW_PMU
    pmu_prepare();
#endif
    uint64_t sum = 0;
    /* Start timing after data and indices have already been initialized. */
    double begin = seconds_now();
#ifdef WINDOW_PMU
    pmu_start();
#endif
    for (unsigned pass = 0; pass < PASSES; ++pass) {
        sum += sum_pass(data, order, COUNT);
    }
#ifdef WINDOW_PMU
    pmu_stop();
#endif
    double elapsed_ms = (seconds_now() - begin) * 1000.0;
    printf("sum=%" PRIu64 "\n", sum);
    printf("sum_window_ms=%.3f per_pass_ms=%.3f\n", elapsed_ms, elapsed_ms / PASSES);
#ifdef WINDOW_PMU
    pmu_report();
#endif
    return 0;
}
```

把两个源文件放在同一目录，在一条 GCC 命令中编译链接。`main.c` 提供输入和计时，`sum_kernel.c` 提供 `sum_pass` 的实现。保留独立的求和函数并关闭链接时优化，便于用 `objdump` 核对两种输入经过了同一段循环。`-fno-tree-vectorize` 让这个例子保留便于跟读的标量路径。

```bash
# 保留标量求和并避免跨文件内联，方便对照两种模式的反汇编。
gcc -O2 -fno-tree-vectorize -fno-lto main.c sum_kernel.c -o array_sum
./array_sum seq
./array_sum shuffle
objdump -d --disassemble=sum_pass ./array_sum
```

在 Windows PowerShell 中使用 MinGW-w64 时，可用同样的源代码和编译选项。

```powershell
# 在 Windows 构建同一个测时程序。
gcc -O2 -fno-tree-vectorize -fno-lto main.c sum_kernel.c -o array_sum.exe
.\array_sum.exe seq
.\array_sum.exe shuffle
objdump -d --disassemble=sum_pass .\array_sum.exe
```

两种运行的首行都应是 `sum=13194126950400`，可用 $24 \times (1048576-1)\times 1048576/2$ 复核。确认求和结果一致以后再比较时间。时间由本机运行得出，受缓存、预取和调度等条件影响。

下面是使用相同编译选项，在 GCC 15.2.0 的 Windows x86-64 目标上得到的循环体。省去地址、机器码和循环前后的指令。Linux 目标的参数寄存器可能不同，可以用同一条 `objdump` 命令查看自己的结果。

```asm
mov    (%rdx),%r8d  # 取当前索引
add    $0x4,%rdx  # 向前移动一个四字节索引
mov    (%rcx,%r8,4),%r8d  # 由索引计算数据地址再取值
add    %r8,%rax  # 在寄存器里累加
cmp    %rdx,%r9  # 比较索引指针与结束地址
jne    sum_pass+0x20  # 未越过循环范围则返回下一轮
```

`%rdx` 指向当前索引，第一条 `mov` 把 32 位下标读入 `%r8d`。第二条指令将索引指针向前移动四字节。第三条用 `%rcx` 中的数据基址加下标乘四，读出元素。写 `%r8d` 会将 `%r8` 的高 32 位清零，下一条 `add` 据此把无符号元素加进 64 位总和。`%r9` 保存索引数组末尾地址，`cmp` 和 `jne` 控制这一轮扫描何时结束。

一次迭代里的第二条加载要等下标，多次迭代之间仍可能有重叠。按顺序访问时，后续数据容易落入邻近缓存行。打乱以后，某行内不同元素的使用被分散到更远的迭代。两种输入同样还要消耗读取索引数组的带宽，这部分计入程序的整体代价。

## 先确定计时的对象和区间 {#pmu-window}

整个求和循环的用时是一批工作完成的耗时。循环中如果有多个互相独立的加载，多个请求可以重叠。把总时间除以加载数，得到的是批量工作中的平均单位成本，里面包含重叠执行的影响。例如每次未命中响应需 90 个周期，若三个请求可以一起发出并一起返回，这三个响应阶段合计约等 90 个周期，而单条的响应延迟仍可能是 90 个周期。

还需要明确用的时间基准。墙钟时间会包含实验窗口中的调度等待。核心周期、参考周期和时钟读数有不同的计数规则。变频、线程迁移或抢占可能使它们的变化不一致。报告“快 20%”时，一并写清所用时间基准、统计区间、每次运行处理多少元素，以及所比较的是单次访问还是整段工作的完成时间。

在 Linux 上，可以先从两个普遍可用的硬件事件开始。`:u` 选择用户态计数，花括号要求将周期与退休指令放入同一组。以下命令测量所启动的整个程序，准备、求和和输出都在这个计数窗口内。

```bash
# 用事件组统计用户态周期和退休指令，进程的初始化也在测量范围内。
perf stat -e '{cycles:u,instructions:u}' -- ./array_sum seq
perf stat -e '{cycles:u,instructions:u}' -- ./array_sum shuffle
```

初始化做了相同的工作，但它建立了内存映射和缓存初态，且开销仍包含在两次运行中。若问题转成「已经开始求和后，每一轮稳定用多久」，应另选只覆盖重复循环的窗口，或按轮次检查前几轮与后续轮次。即使运行 24 轮，也不能从总量倒推出初始化和求和各占多少。某些虚拟机或系统配置会让硬件事件不可用，读结果时应先确认工具报告的事件确有计数。

### 墙钟耗时变长，线程多用了多少周期 {#pmu-scheduled-time}

设同一个求和线程完成固定工作，频率恒为 2 GHz，事件组以 `pid=0, cpu=-1` 跟踪调用线程，并且只数用户态事件。题设忽略系统调用开销，事件组在线程运行期间始终可以计数。第一次线程连续运行 8 ms。第二次在运行 3 ms 后被调度器切走，等待 5 ms 后继续运行剩下的 5 ms。假定两次都退休 2400 万条指令，恢复后缓存状态也与连续运行时相同。

| 观测量 | 连续运行 | 中途等待 |
| --- | ---: | ---: |
| 窗口两端的墙钟差 | 8 ms | 13 ms |
| 线程实际运行时间 | 8 ms | 8 ms |
| 该线程的用户态核心周期 | 1600 万 | 1600 万 |
| 同一事件组内的 IPC | 1.5 | 1.5 |

周期由运行的 8 ms 乘频率得到。第二次多出的 5 ms 内，CPU 可以运行其他线程，但这些周期不会计入这个按线程配置的事件组。于是一次完整求和需要等更久，两个 PMU 读数却保持相同。反过来，实测发现「墙钟变长、周期没变」只能把调度等待列为一种解释。要确认这 5 ms 在哪里，应对照线程 CPU 时间以及切入、切出时间戳。在 Linux 上可以分别读 `CLOCK_THREAD_CPUTIME_ID` 和 `CLOCK_MONOTONIC`，得到线程 CPU 时间和墙钟跨度，再结合事件的用户态过滤条件解释差额。

::: details 练习｜恢复运行后还要重新取数据
保留 5 ms 的调度等待。假定线程恢复后由于缓存状态变化，额外花 1 ms 在用户态执行，退休指令数仍为 2400 万。各读数会怎样变化？

墙钟耗时增至 14 ms，线程运行 9 ms，核心周期增至 1800 万，IPC 降至约 1.33。真实测量若出现这样的读数组合，还需要缓存事件或其他对照才能把额外的 200 万周期归因给缓存。对一段实际的强制空闲时间，也可以沿[同核调度的吞吐和等待例题](./microarch-06d-core-scheduling.md#core-throughput)分别计算等待与执行。
:::

## 从事件选择到 PMU 计数 {#pmu-path}

**PMU** 是处理器的性能监控单元。以 Intel 的架构性能监控为例，核心内部产生退休、周期和访存等事件；硬件按配置选择哪些事件能使计数器累加。Linux 把不同机器上的事件描述组织成可供 `perf` 使用的接口。

<div role="region" aria-label="PMU 计数路径" style="max-width:100%; overflow-x:auto">

| 位置 | 本次测量中要确定什么 |
| --- | --- |
| Linux 中的性能事件 | 事件的类型、配置、所附着的任务或 CPU，以及是否排除内核态等范围 |
| 固定功能计数器 | 计数项由硬件规定，例如退休指令。内核配置它的启用与计数范围 |
| 可编程计数器与事件选择寄存器 | 按事件编号、单位掩码等字段选择要计数的活动。某些事件只能使用特定计数槽 |
| 结果读取 | 原始累计值、事件启用时长，以及真正占用计数器的时长 |

</div>

举例来说，Intel Skylake Server 的 `INST_RETIRED.ANY` 可使用固定计数器 0。该型号的 `MEM_LOAD_RETIRED.L1_MISS` 则有事件编号 `D1H` 和单位掩码 `08H`，计的是含至少一个 L1 未命中加载微操作的已退休加载指令。它的单位是指令，需要和缓存行填充数分开看。`DTLB_LOAD_MISSES.WALK_COMPLETED` 计数由需求数据加载引起、已经结束的页表遍历。该型号还把只命中二级 TLB 的情况定义为另一个事件。分析其他处理器时，按其事件表重新核对。

从要回答的问题反推该读哪一级接口。

<div role="region" aria-label="分析问题与性能事件" style="max-width:100%; overflow-x:auto">

| 想解释的对象 | 可关注的事件例子 | 仍需知道的范围 |
| --- | --- | --- |
| 程序做了多少架构工作 | 退休指令数 | 是哪个线程、核与特权范围，事件是否按 ISA 指令统计 |
| 某一级缓存发生了什么 | 只计需求加载的未命中，或统计该级缓存行填充 | 哪一级，是否合并，是否包括预取与未退休活动 |
| 翻译路径有没有变长 | 一级 DTLB 未命中、下级 TLB 命中、完成的页表遍历 | 记录的是开始还是结束，适用于何种地址翻译情况 |
| 请求在等什么 | 某类在途或阻塞周期 | 是否可能同时存在多个原因，事件能否被直接相加 |

</div>

### 线程换了 CPU，计数跟着谁走 {#pmu-task-vs-cpu}

前面的例题把事件附在求和线程上。若把事件附在一个逻辑 CPU 上，即使程序、事件编号和启停时刻完全相同，参与计数的指令也会变。以 Linux 的 `perf_event_open` 为例，`pid=0` 选调用线程，`cpu=-1` 不限定运行在哪个逻辑 CPU。若保留 `pid=0` 而指定 `cpu=0`，只有这个线程在 CPU 0 上执行时才计数。第三种写法是 `pid=-1, cpu=0`，它按 CPU 0 统计符合条件的执行，线程切换时计数范围仍在 CPU 0。能否打开这种范围的事件，受到系统权限配置约束。

这里使用核心 PMU 的用户态周期与退休指令事件。假设两个逻辑 CPU 都是同一种核心，固定为 2 GHz，且事件在所有符合条件的时段都能占到计数器。求和线程 A 运行 3 ms 后被切出，等待 2 ms，再迁到 CPU 4 运行 5 ms。CPU 0 在 A 切出后改跑线程 B。假设没有别的活动，调度与启停开销忽略不计。

| 墙钟区间 | CPU 0 的用户态代码 | CPU 4 上参与例题的用户态代码 |
| --- | --- | --- |
| 0–3 ms | A，退休 900 万条指令 | 无 |
| 3–5 ms | B，退休 200 万条指令 | A 尚未恢复 |
| 5–10 ms | B，退休 500 万条指令 | A，退休 1500 万条指令 |

分别按三种 `pid, cpu` 组合推导结果。下表每行是一种独立配置，假设组首和组内事件使用同一个范围。

| 参数 | 实际计入的执行 | 周期与退休指令 | IPC |
| --- | --- | --- | ---: |
| `0, -1` | A 的两段，共 8 ms | 1600 万周期，2400 万条 | 1.5 |
| `0, 0` | A 在 CPU 0 的 3 ms | 600 万周期，900 万条 | 1.5 |
| `-1, 0` | CPU 0 上先是 A，随后是 B，共 10 ms | 2000 万周期，1600 万条 | 0.8 |

前两行 IPC 相同，因为 A 在两个 CPU 上的指令速率在题设中恰好相同。第二行只保留了部分工作量。第三行的比值解释的是 CPU 0 上两段程序的合计，不能拿它来判断 A 迁移后的 IPC。运行在 CPU 0 上与被同一个核心或 LLC 影响也是两回事。若想解释共享资源造成的差异，还要查调度位置与事件本身的计数范围。

::: details 练习｜迁移后 IPC 降低

只把 A 在 CPU 4 上退休的指令数改为 1000 万条。其余时序、用时和计数器配置都保留。哪种配置能反映这段变化？

只有 `pid=0, cpu=-1` 覆盖了 A 在 CPU 4 上的执行。它仍记录 1600 万周期，退休总数变为 1900 万，IPC 约为 1.19。另两行的各项读数保持原值。若把 A 的两段 IPC 直接平均，会得到 `(1.5 + 1.0) / 2 = 1.25`，也与全程结果不同。计算全程 IPC 应先把指令数、周期数分别相加，再相除。
:::

### 为什么要看启用时长和实际运行时长 {#pmu-multiplex}

当请求的事件多于可用计数槽时，Linux 可能轮换计数。`perf_event_open` 可以在读取结果中同时返回计数值、`time_enabled` 和 `time_running`。第一个时间是事件所处的启用区间，第二个时间是它在该区间内实际运行的时长。读软件生成的报告时，要注意它展示的是原始值还是已经换算的值。

设一个事件启用了 10 ms，只有前 4 ms 获得计数槽，原始值是 400。按常用比例换算，估计值是 `400 × 10 / 4 = 1000`。若题设已知前 4 ms 正在准备数据，每毫秒恰发生 100 次，后 6 ms 进入较轻的循环，每毫秒只发生 25 次，全窗口应计 `400 + 150 = 550`。轮换到的区间恰好偏在高频阶段，所以线性换算把它的速率用到了剩余 6 ms。

如果实际运行时长为零，就没有采到事件，比例中的分母也为零。这时不能把结果换算成零次，更不能用它计算 IPC。应先检查事件是否成功打开、启用和获得计数槽，以及读取格式和错误返回值，再重新安排测量。假设启用了 10 ms、运行了 0 ms，即使原始计数显示为 0，也只能说明该窗口没有有效计数；真实事件可能一次也没有发生，也可能发生了很多次。

运行时长非零也不自动保证估计可靠。把前例改成只运行 0.1 ms、读到 10 次，比例换算同样给出 1000 次，但这 0.1 ms 只覆盖整个窗口的百分之一。若窗口含初始化、等待和计算等不同阶段，这个短片段可能无法代表其他阶段。检查运行比例只能判断覆盖了多少时间，还需要结合程序阶段判断覆盖了哪段工作。

再考虑要算 IPC（每周期退休指令数）的情形。若指令事件在准备阶段计数，周期事件在求和阶段计数，分别换算再相除会混进阶段差异。将两个事件组成组，是为了让它们在同一段执行上一起获得计数。组本身仍可能受到轮换，或者因为找不到合适的槽位而无法调度，所以还应核对实际运行时长。短小、阶段明确的对照通常比一次开很多事件更便于复算。

#### 分两段读取时，先取差值再换算 {#pmu-delta}

如果程序在运行期间读取同一个事件两次，得到的是该事件自建立以来的累计信息。假设第一次读取为原始计数 400、启用 10 ms、运行 4 ms。第二次读取为原始计数 700、启用 16 ms、运行 6 ms。要估计两次读取之间的事件数，应先分别相减，得到原始增量 300、启用增量 6 ms、运行增量 2 ms。按这一段的比例换算，估计值为 `300 × 6 / 2 = 900`。

若先对两次累计读数分别换算，再相减，就会得到 `700 × 16 / 6 − 400 × 10 / 4 ≈ 867`。这个结果混合了两段不同的运行比例，不能代替第二段自身的估计。若第二段的运行时长增量为 0，就没有这一段的硬件计数时间，无法按比例算出估计值。若计数器在两次读取之间被重置，也要重新建立基线。Linux 的 `PERF_EVENT_IOC_RESET` 只重置计数值，不重置启用与运行时间，因此时间字段仍需用两次读数求差。

::: details 练习｜第二段没有轮换

保留第一次读数，将第二次改为计数 1000、启用 16 ms、运行 10 ms。第二段的运行比例和原始增量分别是多少？

启用与运行增量都是 6 ms，运行比例为 100%。原始增量是 600，这一段按比例换算仍为 600。它依然只覆盖事件配置指定的线程、特权级和启用窗口。
:::

#### 两个事件一起计数，能代表整段执行吗 {#pmu-group-window}

把周期和退休指令放进同一事件组。Linux 会让整组共同占用 PMU，只有所有成员都能安排到硬件计数器上，这一组才会运行。于是指令数和周期数可以在同一段实际计数时间内相除。若整组也需要轮换，还要检查这段时间覆盖了哪些工作。

设同一个求和程序依次运行两个阶段。以下数字是题设。为了便于复算，假定两个阶段核心频率相同，线程一直运行，且事件组只在阶段 A 占用 PMU。

| 阶段 | 实际周期 | 实际退休指令 | 组是否正在计数 |
| --- | ---: | ---: | --- |
| A，索引和数据多数已缓存 | 1,000,000 | 2,000,000 | 是 |
| B，较多加载要等下级返回 | 3,000,000 | 1,500,000 | 否 |

组内原始读数给出 `2,000,000 / 1,000,000 = 2.0`，这是阶段 A 的 IPC。若把两个计数都按 25% 的运行比例放大四倍，求商仍是 2.0。换算不会补上阶段 B 的工作特征。题设已知整段的真实计数，因此可以算出全段 IPC 为 `3,500,000 / 4,000,000 = 0.875`。它也不等于两个阶段 IPC 的算术平均 1.25，因为两个阶段贡献的周期数不同。

::: details 练习｜同样运行 25%，改为只覆盖阶段 B

沿用两个阶段。假定 B 内部的指令退休速率恒定，事件组在 A 没有运行，只在 B 的三分之一时间运行。整段的运行比例、组内读数和 IPC 分别是多少？

组计到 1,000,000 个周期与 500,000 条退休指令。线程一直运行且频率相同，因此组仍只覆盖整段的 25%。这次原始读数的 IPC 是 0.5。把两项读数都乘四，IPC 仍是 0.5。上一种只覆盖 A 的安排有相同的运行比例，IPC 却是 2.0。全段 IPC 按题设仍为 0.875。只有运行比例时，无法判断组实际采到的是哪一段。
:::

::: details 练习｜每个阶段都计一半

保持两个阶段内部的事件速率各自恒定。若事件组在每个阶段都恰好运行一半时间，原始计数的比值是多少？

计到 2,000,000 个周期和 1,750,000 条退休指令，比值为 0.875。两个阶段在样本里保持了原有的周期权重，所以此时能还原整段的 IPC。实测只看到总运行比例时，仍无法据此确认各阶段的覆盖是否均匀。

:::

#### 计数器还有空位，为什么整个事件组仍装不下 {#pmu-counter-slots}

把 PMU 看成一组有编号的计数器。每个可编程槽有自己的计数寄存器和事件选择寄存器。内核将事件编码写入选中的槽，并通过该槽读回计数。某些事件只能接到部分槽位，内核用事件约束掩码记下允许的槽。因此检查整组能否同时计数，还要为每个事件找到一个与其他成员不同的合法槽位。固定功能计数器另有用途，不能拿空闲的固定槽去接任意可编程事件。

看 Linux v6.12 对 Intel Sandy Bridge 的约束表。假设通用槽 0 至 3 都空闲，先只讨论普通计数，忽略其他活动及额外约束。表中的十六进制编码分别包含事件号和单位掩码，右列是另一回事，表示可以使用哪些槽。例如 `0x4` 是第 2 位为 1，表示槽 2。

| 事件 | 事件号和单位掩码 | Linux 槽位掩码 | 可用通用槽 |
| --- | --- | --- | --- |
| A，`CYCLE_ACTIVITY.CYCLES_L1D_PENDING` | `0x02a3` | `0x4` | 2 |
| B，`CYCLE_ACTIVITY.STALLS_L1D_PENDING` | `0x06a3` | `0x4` | 2 |
| C，`CYCLE_ACTIVITY.STALLS_L2_PENDING` | `0x05a3` | `0xf` | 0、1、2、3 |

A 和 B 各自可以计数，但都只能用槽 2。其余三个槽即使空闲，也没有办法同时安置二者。A 和 C 则能同时运行：令 A 用槽 2，C 用槽 0。若先给 C 分配了槽 2，检查时需要改排刚才的分配，不能据此判定整组一定失败。Linux 的 x86 PMU 在事件初始化时会验证组约束，可直接拒绝没有合法分配的组合。另有一种情况，整组本来能分配，却在实际运行时和其他活动争槽，只在部分窗口获得 PMU。前者应检查型号和成员组合，后者则看已经介绍的 `time_running`。同组测不到的两个量若拆开运行，可以各自得到数据，但只能在控制工作量和阶段的前提下比较两个重复实验。

下面的 C11 模型枚举两个事件可以使用的槽，打印第一组合法分配。`allowed` 是事件的候选位图，`available` 是题设中空闲的通用槽位图。循环只保留两个事件选中不同槽的情况。它演示的是这三个掩码的约束，内核还会检查计数模式、资源共享和实际运行条件。

```c
#include <stdio.h>

static void place(const char *name, unsigned first_allowed,
                  unsigned second_allowed, unsigned available)
{
    /* Event masks specify eligibility; available also removes slots held by other events. */
    const unsigned first = first_allowed & available;
    const unsigned second = second_allowed & available;

    for (unsigned i = 0; i < 4; ++i) {
        if (!(first & (1u << i))) continue;
        for (unsigned j = 0; j < 4; ++j) {
            /* The two events need distinct compatible slots in the same interval. */
            if (i != j && (second & (1u << j))) {
                printf("%s: slots %u and %u\n", name, i, j);
                return;
            }
        }
    }
    printf("%s: no assignment\n", name);
}

int main(void)
{
    place("A+B", 0x4, 0x4, 0xf);
    place("A+C", 0x4, 0xf, 0xf);
    place("A+C, slot 2 occupied", 0x4, 0xf, 0xb);
    return 0;
}
```

```text
A+B: no assignment
A+C: slots 2 and 0
A+C, slot 2 occupied: no assignment
```

::: details 练习｜把被占用的槽从 2 换成 0

令槽 0 暂时被其他事件占用，槽 1、2、3 可用。现在 A+C 还能放下吗？A+B 呢？

A 仍用槽 2，C 可以改用槽 1 或 3。A+B 仍装不下，因为两者都必须用槽 2。只知道空闲槽有三个，无法推出这两组的调度结果。
:::

### 只给求和段打开计数器 {#pmu-region}

前面的程序在数据与索引初始化之后才取第一次单调时钟，由最后一次求和结束后的读数计算耗时。Linux 使用 `CLOCK_MONOTONIC`，Windows 使用 `QueryPerformanceCounter`。这种区间计时保留了窗口内的抢占和等待，也包含函数调用与循环控制。用 `perf stat` 启动整个进程时，即便程序自己只报求和段的时间，外部计数仍会覆盖准备数据的阶段。

下面的 Linux 组件把计数也放进同一个求和区间。它先打开周期事件当作组首，再打开退休指令事件并加入该组。`pid=0` 和 `cpu=-1` 将统计范围设为调用线程。用 `exclude_kernel` 排除内核态，再用 `exclude_hv` 排除虚拟机监控器。两个事件在这对启停调用之间一起计数。墙钟的两个读数放在启停操作的外侧，所以墙钟区间还包括启停开销。

把以下代码保存为 `pmu_window.c`。程序从组首文件描述符一次读出整组结果，并用事件 ID 辨认周期和指令计数。打开事件失败时程序会给出系统错误。可以运行前面不带 `WINDOW_PMU` 的版本，单独核对求和和计时。

~~~c
#define _GNU_SOURCE
#include <inttypes.h>
#include <linux/perf_event.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <unistd.h>

enum { CYCLES, INSTRUCTIONS, EVENT_COUNT };
static int counters[EVENT_COUNT];
static uint64_t ids[EVENT_COUNT];

struct group_read {
    uint64_t count, enabled, running;
    struct { uint64_t value, id; } events[EVENT_COUNT];
};

static void fail(const char *action)
{
    perror(action);
    exit(EXIT_FAILURE);
}

void pmu_prepare(void)
{
    static const uint64_t configs[EVENT_COUNT] = {
        PERF_COUNT_HW_CPU_CYCLES, PERF_COUNT_HW_INSTRUCTIONS
    };
    for (unsigned i = 0; i < EVENT_COUNT; ++i) {
        struct perf_event_attr attr = {
            .type = PERF_TYPE_HARDWARE,
            .size = sizeof attr,
            .config = configs[i],
            .disabled = i == CYCLES,
            .exclude_kernel = 1,
            .exclude_hv = 1,
            .read_format = PERF_FORMAT_GROUP | PERF_FORMAT_ID |
                           PERF_FORMAT_TOTAL_TIME_ENABLED |
                           PERF_FORMAT_TOTAL_TIME_RUNNING
        };
        /* Open cycles as the group leader, then attach the instruction event. */
        int group = i == CYCLES ? -1 : counters[CYCLES];
        /* Count the current thread and follow it across CPU migration. */
        long fd = syscall(SYS_perf_event_open, &attr, 0, -1, group,
                          PERF_FLAG_FD_CLOEXEC);
        if (fd < 0)
            fail("perf_event_open");
        counters[i] = (int)fd;
        if (ioctl(counters[i], PERF_EVENT_IOC_ID, &ids[i]) < 0)
            fail("PERF_EVENT_IOC_ID");
    }
}

void pmu_start(void)
{
    /* Enabling the leader starts the group together. */
    if (ioctl(counters[CYCLES], PERF_EVENT_IOC_ENABLE, 0) < 0)
        fail("PERF_EVENT_IOC_ENABLE");
}

void pmu_stop(void)
{
    /* Stop the measured group before reading or printing results. */
    if (ioctl(counters[CYCLES], PERF_EVENT_IOC_DISABLE, 0) < 0)
        fail("PERF_EVENT_IOC_DISABLE");
}

void pmu_report(void)
{
    struct group_read result;
    ssize_t size = read(counters[CYCLES], &result, sizeof result);
    if (size < 0)
        fail("read perf group");
    if ((size_t)size != sizeof result || result.count != EVENT_COUNT) {
        fputs("Incomplete perf group read\n", stderr);
        exit(EXIT_FAILURE);
    }
    close(counters[INSTRUCTIONS]);
    close(counters[CYCLES]);

    uint64_t values[EVENT_COUNT] = {0};
    bool seen[EVENT_COUNT] = {false};
    for (unsigned i = 0; i < EVENT_COUNT; ++i) {
        for (unsigned j = 0; j < EVENT_COUNT; ++j) {
            /* Identify each counter by its event ID in the group response. */
            if (result.events[i].id == ids[j]) {
                values[j] = result.events[i].value;
                seen[j] = true;
                break;
            }
        }
    }

    printf("enabled_ns=%" PRIu64 " running_ns=%" PRIu64 "\n",
           result.enabled, result.running);
    /* Reject unusable counts before dividing by the measured cycles. */
    if (!seen[CYCLES] || !seen[INSTRUCTIONS] || result.running == 0 ||
        values[CYCLES] == 0) {
        fputs("No usable IPC for this run\n", stderr);
        exit(EXIT_FAILURE);
    }
    printf("cycles_raw=%" PRIu64 " instructions_raw=%" PRIu64 " ipc=%.3f\n",
           values[CYCLES], values[INSTRUCTIONS],
           (double)values[INSTRUCTIONS] / (double)values[CYCLES]);
}
~~~

~~~bash
# 启用带有明确开始、结束边界的进程内 PMU 测量。
gcc -O2 -fno-tree-vectorize -fno-lto -DWINDOW_PMU \
    main.c sum_kernel.c pmu_window.c -o array_sum_pmu
./array_sum_pmu seq
./array_sum_pmu shuffle
~~~

准备工作、计数器组的创建和最终打印都在计数区间外。计数区间覆盖 24 次求和，也包含启停调用之间少量用户态的控制指令。检查输出时，先核对两种顺序的总和，再看 `running_ns` 与 `enabled_ns`。例如两者是 4 ms 与 10 ms，说明组只覆盖了启用时间的一部分。周期和退休指令是在获得计数槽的同一段时间内一起数的，原始值相除得到的是这段时间的 IPC。若该组只在部分阶段运行，IPC 未必代表完整的 24 轮。把两项各乘同一个比例，IPC 也不会因此变得更有代表性。

### 硬件槽换了，累计读数怎样接起来 {#pmu-userpage}

上面的程序通过 `read()` 取回同一个事件组的结果。Linux 还可以为事件文件描述符映射一页元数据，让满足条件的 x86 自监测程序从用户态读取当前分配的硬件计数器。这里跟踪的是**同一个线程自己的一个退休指令事件**。线程被抢占后再恢复时，事件可能被安排到另一个槽。要理解为什么累计值可以接着增加，先分清 perf 事件和硬件计数寄存器存的是哪两份状态。

| 元数据页字段 | 指向或保存什么 | 怎样参与读取 |
| --- | --- | --- |
| `index` | 内核公布的硬件计数选择值加一 | 非零时提供当前选择值，零表示当前没有可按这条路径直接读取的计数器 |
| `pmc_width` | 硬件计数值的有效位数 | 先按有效位宽解释原始值，再把符号扩展到累加所用的宽度 |
| `offset` | 内核维护的计数基准 | 槽可读时加上当前硬件值；事件已经卸下时，本题中保存已结算的累计值 |
| `lock` | 元数据更新的序号 | 用于确认选择值和基准来自同一轮更新 |

下面按 Linux v6.12 的 x86 路径复算。假设内核已经累计了 10000 条退休指令，把事件装到一个 48 位硬件计数器，并把初始计数设为 −16。把负值写进窄计数器后，只保留低 48 位。内核公布的基准为 `10000 - (−16) = 10016`。随后执行 11 条指令，硬件增至 −5。读取的有效位是 `0xfffffffffffb`，把它按 48 位符号扩展后再加到 10016，就得到 10011。如果把这 48 位直接当作普通的正整数相加，结果会多出整整 `2^48`。

| 时刻 | 元数据中的 `offset` | 当前硬件值（按 48 位解释） | 得到的事件累计值 |
| --- | ---: | ---: | ---: |
| 第一次装入时 | 10016 | −16 | 10000 |
| 又退休 11 条指令 | 10016 | −5 | 10011 |
| 事件卸下，旧槽读数已经结算 | 10011 | 无，`index=0` | 10011 |
| 换槽后以 −32 开始，又退休 4 条 | 10043 | −28 | 10015 |

元数据页与硬件寄存器可能跨一次调度更新。假如读者先取到了 10016，接着才读到新槽里的 −28，混合结果是 9988，甚至比本题的初始累计值还小。内核接口要求用同一轮的序号验证整次读取，确保取到同一版本的字段；序号显示正在更新或读完时已改变，就重新取样。正在运行的事件还要有 `cap_user_rdpmc`，才可以按这条路径读取当前硬件增量。缺少该能力时，可以继续使用前文的 `read()` 路径。

这一步解决的是如何取得当前累计数。如果事件和其他事件轮流共用硬件槽，累计值仍只包括实际占用计数器时数到的事件。要对整段执行作判断，仍需核对[启用与运行时间](#pmu-multiplex)和工作阶段。

下面的 C11 模型用已经稳定的快照复算表中三次读取。程序只解释固定的 48 位字段，不访问硬件寄存器。事件卸下时，模型仅使用已经结算到软件的累计值。

```c
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

static int64_t count_from_snapshot(int64_t offset, bool active, uint64_t raw)
{
    /* With no assigned hardware slot, the offset alone is the software count. */
    if (!active)
        return offset;

    const uint64_t modulus = UINT64_C(1) << 48;
    uint64_t bits = raw & (modulus - 1);
    int64_t signed_count = (int64_t)bits;
    /* Sign-extend a 48-bit hardware counter before adding it to the offset. */
    if (bits & (modulus >> 1))
        signed_count -= (int64_t)modulus;
    return offset + signed_count;
}

int main(void)
{
    printf("running: %" PRId64 "\n",
           count_from_snapshot(10016, true, UINT64_C(0xfffffffffffb)));
    printf("scheduled out: %" PRId64 "\n",
           count_from_snapshot(10011, false, 0));
    printf("running again: %" PRId64 "\n",
           count_from_snapshot(10043, true, UINT64_C(0xffffffffffe4)));
    return 0;
}
```

```text
running: 10011
scheduled out: 10011
running again: 10015
```

::: details 练习｜新槽里的计数跨过了零

沿用最后一行的基准 10043。事件从 −32 开始，随后一共退休了 36 条指令。假定读取发生在内核处理回卷、重新装载计数器之前，硬件有效位会读到什么？累计值是多少？

硬件以低 48 位计数，跨过零后读到 `0x000000000004`，符号扩展得到 +4。将它加到 10043 得 10047，也等于重新安排前已累计的 10011 加 36。
:::

### 为什么样本会落在加法指令上 {#pmu-sampling-skid}

上面的计数程序在窗口结束后读取累计值。如果想知道循环里哪条指令更常遇到 L1 未命中，就要采样。以固定周期为例，PMU 每累计一定数量的所选事件，就产生一次采样机会。Linux 可以把样本写入环形缓冲区，供用户态读取。样本可包含 `PERF_SAMPLE_IP`，即记录的指令地址。累计值回答窗口里数到了多少次，样本用于估计这些事件在代码里的分布。

设求和循环被编译成下面的指令序列。地址和寄存器是例题给定的，依赖关系与前文的间接索引求和相同。

```asm
0x1200  mov  eax, DWORD PTR [rsi+rcx*4]  ; 读索引
0x1203  mov  edx, DWORD PTR [rdi+rax*4]  ; 按索引读数据
0x1206  add  r8, rdx                   ; 累加
0x1209  inc  rcx                       ; 前进到下一个索引
```

假设 `0x1203` 的一次退休加载触发了 L1 未命中事件的采样。如果使用普通的溢出中断记录指令地址，事件触发后，处理器可能继续执行几条指令，到采样时才记下 `0x1206` 或 `0x1209`。这种事件位置与记录位置之间的偏移称为 **skid**。如果报告把样本记在 `add` 上，把它旁边的计数直接归为这条加法的缓存行为，就会把事件解释错。

以本篇的 Skylake Server 为例，Intel 的事件表将 `MEM_LOAD_RETIRED.L1_MISS` 标为支持 PEBS（Precise Event Based Sampling，精确事件采样）记录触发事件的指令地址。Linux 的 `precise_ip` 可以请求更严格的定位，取值 2 请求零 skid，取值 3 要求零 skid，能否使用要看 PMU 和所选事件。读原始样本时，`PERF_RECORD_MISC_EXACT_IP` 表示该条样本的 IP 对应触发事件的指令。若在这个例子里收到标为精确的 `0x1203`，就可以把样本定位到第二条加载。

即使定位精确，样本的单位仍由事件定义决定。这里统计的是满足条件的已退休加载指令。如果窗口内有 10,000 次符合事件定义的加载，采用每 1,000 次触发一次的教学设定，只会得到约 10 次采样机会。实际读报告还要核对丢失记录、采样周期和计数器运行时长。若要比较循环中两条加载各自的未命中**比例**，还需要对应的加载执行次数，不能直接拿两条指令的未命中样本数当比例。

::: details 练习｜样本集中在哪条加载，能说明什么？

一段展开后的循环里，加载 A 执行 1,000,000 次，加载 B 执行 100,000 次。每 1,000 次事件触发一次采样，两处分别有 40 和 20 个精确未命中样本。假定采样没有丢失，且样本在两处的占比能代表各自的未命中次数。估算哪条加载的未命中总量较大，哪条加载的未命中比例较高。

按题设估算，A 约有 40,000 次未命中，B 约有 20,000 次。除以各自执行次数后，A 约为 4%，B 约为 20%。换算总量时用到了样本代表事件分布的前提，换算比例时还用到了各条指令的执行次数。
:::

::: details 练习｜样本位置都正确，次数估计也会偏吗？

用一组便于手算的事件序列。A 和 B 的需求未命中严格交替，A 占奇数位置，B 占偶数位置。整个窗口有 2,000 次事件，计数从 0 开始，采样定位精确，而且没有丢失。采样周期分别取 1,000 和 999，会记录哪些事件？

| 采样周期 | 窗口内触发位置 | 记录的加载 | 实际未命中数 |
| ---: | --- | --- | --- |
| 1,000 | 1,000、2,000 | B、B | A、B 各 1,000 次 |
| 999 | 999、1,998 | A、B | A、B 各 1,000 次 |

第一组采样总发生在偶数位置，因此它记录的每个 IP 都正确，却遗漏了 A 的全部事件位置。如果把两条 B 样本各乘以 1,000，就会高估 B 并把 A 估为零。第二组刚好走过两个位置。实测中可以换用不同周期或比较不同测量窗口的结果，也可用独立的事件计数核对总量。定位精确解决的是每条样本归给哪条指令，样本分布仍要另行验证。

:::

### 样本来不及读走，内核怎样报告丢失 {#pmu-ring-loss}

采样中断已经产生、内核已经准备好一条样本，并不保证报告里会看到它。沿用上面的求和循环，假定 Linux 为一个采样事件使用**向前写入且不覆盖旧记录**的 perf 环形缓冲区。内核写记录，用户态的 `perf` 程序读记录。循环执行到较密集的一段时，新记录可能比消费者取走旧记录更快。

映射的起始页是元数据页。`data_offset` 和 `data_size` 给出后方记录区的位置和大小。`data_head` 是内核已经发布的写入位置，`data_tail` 是消费者已经读过的位置。读取的逻辑区间是 `[data_tail, data_head)`。两个位置随使用向前推进。找实际字节时才按缓冲区大小取模，因此一条记录可能前半截在记录区末尾，后半截接在开头。每条记录的 `perf_event_header` 给出类型和长度，消费者按长度走到下一条。

写入和发布有顺序要求。内核先写完记录数据，再发布新的 `data_head`。消费者先取得这个位置，再读取它所覆盖的字节，读完以后才更新 `data_tail`。前一对顺序防止消费者看到新位置却读到旧字节，后一对防止生产者在消费者读完以前复用这段空间。这是[发布数据时的内存顺序](./microarch-01h-memory-order.md#coherence-release-acquire)在实际接口中的一例。

#### 腾出一点空间，为什么下一条仍可能写不进来

用一个缩小的 64 字节记录区复算。真实 perf 记录区按页配置；此处把区缩小便于手算。使用 Linux v6.12 的前向空间判断，环内保留一个字节来区分满与空，所以最多可用 63 字节。假定普通样本含 8 字节记录头、8 字节 IP 与 8 字节线程标识，共 24 字节。关闭 `sample_id_all` 时，`PERF_RECORD_LOST` 在本例也占 24 字节，由记录头、事件 ID 字段和丢失数构成。

最初 `head = tail = 56`，缓冲为空。样本 A 写逻辑位置 56 到 79，所以先用记录区末尾的 8 字节，再用开头的 16 字节。样本 B 接着写位置 80 到 103。以下各行给出事件处理后的状态。

| 事件 | `head` | `tail` | 等待报告的丢失数 | 结果 |
| --- | ---: | ---: | ---: | --- |
| A、B 依次写入 | 104 | 56 | 0 | 两条占 48 字节，还有 15 字节可用 |
| 尝试写样本 C | 104 | 56 | 1 | 15 字节放不下 24 字节，保留 A、B |
| 用户读走 A，再尝试写 D | 104 | 80 | 2 | 39 字节放不下丢失记录和 D 所需的 48 字节 |
| 用户读走 B，再尝试写 E | 152 | 104 | 0 | 先写丢失记录，报告 2，再写样本 E |

C 没写进去时，内核只增加缓冲区的丢失计数。下一次准备写 D，源码把丢失记录的长度加到 D 的长度上，按两条记录的总量申请空间。所以空出 24 字节后，能单独存一条样本，也可能因本轮要先报告丢失而仍然不足。写 E 的这一轮一次取得 48 字节，先交付丢失数量，再交付 E。丢失记录没有 C、D 本来的 IP，报告无法靠这个数字补回它们在程序中的位置。即使运行过程中发生过丢失，若随后一直没有成功写入，也可能看不到这条延后报告。

下面的 C11 模型只复算空间检查。读走样本时由 `main` 推进尾位置，输出与表格逐行对应。

```c
#include <stdio.h>

enum { CAPACITY = 64, SAMPLE_SIZE = 24, LOST_SIZE = 24 };
struct Ring {
    unsigned head;
    unsigned tail;
    unsigned lost;
};

static void sample(struct Ring *ring, char name)
{
    /* Derive free bytes from the logical positions, including the reserved byte. */
    unsigned available = CAPACITY - 1 - (ring->head - ring->tail);
    /* A pending loss record needs room before the next sample can be appended. */
    unsigned need = SAMPLE_SIZE + (ring->lost ? LOST_SIZE : 0);
    if (available < need) {
        ++ring->lost;
        printf("%c dropped: space=%u need=%u pending=%u\n",
               name, available, need, ring->lost);
        return;
    }

    /* Wrap the byte offset only when placing a record into the physical ring. */
    printf("%c saved: offset=%u reported_lost=%u\n", name,
           (ring->head + need - SAMPLE_SIZE) % CAPACITY, ring->lost);
    ring->head += need;
    ring->lost = 0;
}

int main(void)
{
    struct Ring ring = { .head = 56, .tail = 56, .lost = 0 };
    sample(&ring, 'A');
    sample(&ring, 'B');
    sample(&ring, 'C');
    ring.tail += SAMPLE_SIZE;
    sample(&ring, 'D');
    ring.tail += SAMPLE_SIZE;
    sample(&ring, 'E');
    return 0;
}
```

```text
A saved: offset=56 reported_lost=0
B saved: offset=16 reported_lost=0
C dropped: space=15 need=24 pending=1
D dropped: space=39 need=48 pending=2
E saved: offset=0 reported_lost=2
```

::: details 练习｜消费者一次读走 A 和 B

改动上一题的读取顺序。C 仍因空间不足被丢弃。D 来之前，消费者已经读走 A 和 B。D 会怎样写入？它记录的丢失数是多少？

此时 `head = tail = 104`，有 63 字节可写。内核可先写一条 `PERF_RECORD_LOST`，报告 C 这一条丢失，再写 D。D 从逻辑位置 128 开始，对应缓冲区偏移 0。写完后 `head` 为 152。
:::

解释样本比例时，要把丢失和前一节的 skid 分开。skid 影响已保存样本的指令位置。缓冲区容量不足则会让某段时间内产生的记录根本消失。若丢失集中在循环最忙的阶段，即使已有样本的指令位置都精确，按可见样本计算的比例仍可能偏离全程。

## 读完四组数据，能把差异解释到哪一步 {#pmu-attribution}

沿用同一访问循环，假设实验还能够控制数据缓冲区使用普通页还是大页。若要先算页大小怎样改变遍历次数，可以复习[四个地址的 TLB 容量例题](./microarch-02a-translation.md#sv39-tlb-reach)。每种条件重复多次，给出各条件的中位数，计数器均覆盖完整的测量窗口。以下是**构造数据**。上面的可运行程序只提供访问顺序，页大小和表中数值是这道归因题的额外条件。

读 PMU 表时要把三种结论分开。第一，某事件计数增加，只说明在所选范围和事件定义下记录到更多次活动。第二，时间同时增加，说明活动与变慢出现在同一测量条件中。第三，要说该活动造成了多少延迟，还需要知道它是否处在关键路径，以及它是否与其他等待重叠。比如一次页表遍历可能发生在数据加载的关键路径上，也可能与另一笔独立加载并行；遍历次数相同，暴露给程序的等待时间可以不同。反过来，页表遍历数增加而耗时几乎不变，也可能表示遍历被其他工作隐藏，不能据此断言计数器错误。

因此，归因至少要同时核对访问路径、事件定义、测量窗口和依赖关系。改变页大小后，如果遍历数下降而时间也下降，这与“翻译等待有所减少”相符；若要把时间差全算给 TLB，还需排除页数变化对缓存占用、预取行为和内存布局的影响。PMU 提供的是观察约束，程序依赖链和对照条件才帮助判断哪些活动能限制完成时间。

<div role="region" aria-label="普通页与大页的四组题设数据" style="max-width:100%; overflow-x:auto">

| 地址访问顺序 | 关联数据的页大小 | 时间 | 完成的页表遍历 | 数据需求加载的 L1 未命中 |
| --- | --- | ---: | ---: | ---: |
| 顺序 | 普通页 | 120 μs | 32 | 320 |
| 乱序 | 普通页 | 228 μs | 190 | 520 |
| 顺序 | 大页 | 111 μs | 2 | 340 |
| 乱序 | 大页 | 151 μs | 3 | 510 |

</div>

普通页下两个版本差 108 μs，大页下差 40 μs；遍历次数的差从 158 降到 1。可以支持的解读是：改变页大小后，遍历行为和时间差同时显著变化，翻译成本是值得进一步验证的解释。与此同时，L1 未命中仍然有不小差别。它可能与大页条件下残留的 40 μs 有关，但这张表还没给出从哪一级返回、请求重叠程度或预取效果。

很容易进一步写成“每次页表遍历固定花了 `68 μs / 157`”。这个结论还需要证明两个版本间的其他成本都不变，而且所有遍历都阻塞了程序的关键路径。大页还可能改变虚实布局、缓存组分布或预取所见的页边界，所以可以继续做更细的对照。测量前应分别准备可比较的缓存初态和翻译初态，并记录页大小是否确实生效。对有重复阶段的程序，可以交错运行 A、B，观察各轮差值的分布，排除总是先测某一方导致的初态偏差。

如果目标是确认“某些迟到的预取获益”，应找能够说明地址请求、在途合并或填充时序的证据。一个总缓存未命中计数可能保持不变，因为[需求仍发生了 L1 未命中](./microarch-02-prefetch.md#prefetch-fill)，它只是更早拿到同一个下级响应。选择记录时，从假设的因果链倒推所需事件，比先收集许多同名计数更有效。

### 同样四次未命中，为什么有时只等一轮 {#pmu-miss-overlap}

把上面的归因问题缩小为四次加载。假设四条加载各读不同的冷缓存行，都发生 L1 未命中，每条从发出到数据返回都要 80 周期。比较两种数据依赖。第一种访问沿链表前进，后一条要等前一条返回地址。第二种的四个地址起初都已就绪，可以连续发出，最后一条计算需要全部四个结果。题设允许每周期发一条，并忽略地址生成、退休和最后计算的额外延迟。

<div role="region" tabindex="0" aria-label="四次缺失请求的发出与返回时刻" style="max-width:100%; overflow-x:auto">

| 数据依赖与资源 | 四笔请求的发出周期 | 四笔请求的返回周期 | 从首次发出到数据全部齐备 |
| --- | --- | --- | ---: |
| 串行，后一条的地址依赖前一条 | 0、80、160、240 | 80、160、240、320 | 320 周期 |
| 地址独立，允许四笔在途 | 0、1、2、3 | 80、81、82、83 | 83 周期 |
| 地址独立，但仅允许两笔在途 | 0、1、80、81 | 80、81、160、161 | 161 周期 |

</div>

第三行假定返回当拍可以重新使用空出的名额。第 2 周期第三个地址已经就绪，但前两项仍占用在途资源。直到第 80 周期第一项返回，第三项才能发出。对应到缓存结构，可以把这个限制理解为只剩两项 [MSHR](./microarch-01a-mshr.md#mshr-limits) 可用。具体机器还可能受发射端口或下级排队限制。

三行都累计了 `4 × 80 = 320` 个请求周期，这相当于把每条请求的在途区间分别计时。多个区间重叠时，同一处理器周期会被重复计入这笔总和。完整的程序耗时还要追踪最后一项结果到来前，程序能否在其他指令上做有用工作。实际测量中，如果未命中数相同而时间不同，可以先从反汇编找出地址依赖，再核对在途请求数量和下级服务时间。[乱序执行篇](./microarch-03-execution.md#ooo-retire)解释了为什么返回与退休也可能分处不同周期。

::: details 练习｜还有一笔独立工作

沿用第二行。假设最后一条计算除了四笔读的结果，还要等另一笔与这些加载无关的计算到第 100 周期才结束。若把单笔读延迟从 80 降为 70，最后一条计算能提前吗？

四个读结果从第 83 周期全部齐备提前到第 73 周期，但另一项输入还是第 100 周期才就绪。最后一条计算的最早开始时刻仍为 100。即使测到了内存侧的改善，也要看被缩短的等待是否限制了最终完成时间。
:::

### 观察窗口切到遍历中间，怎样计开始、完成与占用 {#pmu-walk-window}

考察只处理本程序公开数据的两次加载。以 Intel Skylake Server 的事件定义为背景，题设给出两个独立遍历的起止时刻。C 在第 10 周期开始，到第 30 周期完成；D 在第 16 周期开始，到第 26 周期完成。两次都成功，省略嵌套翻译与额外遍历。用半开区间表示活动和测量窗口。例如 [15,30) 包括第 15 周期，不包括第 30 周期。

开始和完成是瞬时事件，判断相应时刻是否落在窗口内。`WALK_ACTIVE` 按窗口内至少一个遍历器工作的周期数增加，`WALK_PENDING` 则把各遍历器在窗口内工作了多少周期加起来。把同一段执行逐拍填入下表，可以看出四种计数如何各自变化。

| 计数窗口 | 开始次数 | 完成次数 | 有遍历器在忙的周期 | 工作周期之和 |
| --- | ---: | ---: | ---: | ---: |
| [10,31) | 2 | 2 | 20 | 30 |
| [15,25) | 1 | 0 | 10 | 19 |
| [15,31) | 1 | 2 | 15 | 25 |

第二行中，C 在开启计数前已经开始，D 的开始落在窗口里。C 在整个十周期内都在忙，D 只从 16 工作到 25 前，共贡献九周期，所以工作周期之和是 19。把窗口终点移到 31 后，两次完成都被记录，但 C 的开始仍在窗口外。一段计数里出现完成次数多于开始次数，可以由窗口两端的在途工作解释。占用计数也不能直接换成任务停顿时间。

下面的 C11 程序只复算题设中的事件和区间。保存为 `walk_window.c`，用 `gcc -std=c11 -O2 -Wall -Wextra walk_window.c -o walk_window` 编译运行。

```c
#include <assert.h>
#include <stdio.h>

struct Walk { unsigned start, end; };

static void report(unsigned begin, unsigned end)
{
    const struct Walk walks[] = {{10, 30}, {16, 26}};
    unsigned started = 0, completed = 0, active = 0, pending = 0;

    assert(begin <= end);
    for (unsigned tick = begin; tick < end; ++tick) {
        unsigned busy = 0;
        for (unsigned i = 0; i < sizeof walks / sizeof walks[0]; ++i) {
            const struct Walk *w = &walks[i];
            /* Count boundary events separately from occupancy of [start, end). */
            started += tick == w->start;
            completed += tick == w->end;
            busy += w->start <= tick && tick < w->end;
        }
        /* One active cycle can contribute several pending walk cycles. */
        active += busy != 0;
        pending += busy;
    }
    printf("[%u,%u): start=%u complete=%u active=%u pending=%u\n",
           begin, end, started, completed, active, pending);
}

int main(void)
{
    report(10, 31);
    report(15, 25);
    report(15, 31);
    report(15, 30);
    return 0;
}
```

```text
[10,31): start=2 complete=2 active=20 pending=30
[15,25): start=1 complete=0 active=10 pending=19
[15,31): start=1 complete=2 active=15 pending=25
[15,30): start=1 complete=1 active=15 pending=25
```

::: details 练习｜终点提前一个周期，哪些计数会变

把第三行窗口改成 [15,30)。为什么两个占用计数不变，完成次数却少了一个？

C 在第 29 周期仍在执行，第 30 周期才结束。新窗口仍覆盖从 15 到 29 的全部忙碌周期，因此两个占用计数不变。被排除的第 30 周期正好有 C 的完成事件，所以只剩 D 的完成。
:::

读数的含义还取决于分母。上一题用同一批翻译事件改变窗口；下面改用固定窗口内的两组已知标签，区分“读数判快”和“已知状态确实存在”。假定状态存在时有 90% 判快，状态不存在时有 5% 判快。在 100 条存在、100 条不存在的记录中，有 90 条真快和 5 条误判，占比是 90/95。若存在的仍是 100 条，不存在的增至 2,000 条，则有 90 条真快和 100 条误判，占比变为 90/190。两个条件下的判定比例都没变，快读数的证据强度却因样本构成而变。实际数据的标签应独立于计时阈值取得。

<span id="阈值判断要带上分母" data-moved-section="./microarch-04b-observation.html#evidence-base-rate" aria-hidden="true"></span>

本节的计时和事件计数用于解释一段工作为什么变慢。下一节再用[阈值误判和样本比例](./microarch-04b-observation.md#evidence-base-rate)回答另一类问题：单次读数有多大把握支持某个状态判断。

::: details 练习：相同的 L1 未命中是否意味着相同的等待
两个版本各有 50 次 L1 需求未命中。A 中有 40 次在需求前已经由预取发出对应下级请求，需求到达后合并。B 中 50 次都要在需求到达后启动。两者的 L1 未命中计数可以相同吗？至少还要对照哪两类信息？

可以。合并前的一次查找仍可能在 L1 未命中。至少要看等待来自哪一级，以及下级请求是何时开始的或有无在途合并。若要算总时间，还应考虑多个需求之间是否可以并行。
:::

## 参考文献

- [Linux v6.12 的采样精度请求与样本标志](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/perf_event.h)
- Linux perf 环形缓冲区。[映射、读取和内存顺序](https://docs.kernel.org/userspace-api/perf_ring_buffer.html) · [v6.12 空间检查及丢失记录实现](https://kernel.googlesource.com/pub/scm/linux/kernel/git/torvalds/linux/+/refs/tags/v6.12/kernel/events/ring_buffer.c)
- Linux v6.12 的 perf 用户态元数据。[字段与一致读法](https://kernel.googlesource.com/pub/scm/linux/kernel/git/torvalds/linux/+/refs/tags/v6.12/include/uapi/linux/perf_event.h) · [内核怎样更新基准](https://kernel.googlesource.com/pub/scm/linux/kernel/git/torvalds/linux/+/refs/tags/v6.12/kernel/events/core.c) · [x86 计数器的初值、槽选择与位宽](https://kernel.googlesource.com/pub/scm/linux/kernel/git/torvalds/linux/+/refs/tags/v6.12/arch/x86/events/core.c)
- [Linux v6.12 的 Sandy Bridge 事件约束](https://github.com/torvalds/linux/blob/v6.12/arch/x86/events/intel/core.c) · [x86 PMU 的槽位分配和事件组验证](https://github.com/torvalds/linux/blob/v6.12/arch/x86/events/core.c)
- [Intel Skylake Server 核心性能事件表](https://perfmon-events.intel.com/platforms/skylakex/core-events/core/)
- [Intel 软件开发者手册第 3 卷，性能监控](https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html)
- [Linux 性能事件权限](https://docs.kernel.org/admin-guide/perf-security.html)
- [Linux perf_event_open](https://man7.org/linux/man-pages/man2/perf_event_open.2.html)
- [Linux clock_gettime，单调时钟和线程 CPU 时间](https://man7.org/linux/man-pages/man3/clock_gettime.3.html)
- [Linux perf stat 的计数和计时选项](https://man7.org/linux/man-pages/man1/perf-stat.1.html)
- [Linux perf list 的事件分组与可用事件](https://man7.org/linux/man-pages/man1/perf-list.1.html)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>上一篇</small><strong>分支预测器怎样决定下一次取指</strong></span>](./microarch-03a-fetch-prediction.md){.article-nav-card .article-nav-prev rel=prev}

[<span class="article-nav-text"><small>下一篇</small><strong>一次缓存计时能说明什么</strong></span>](./microarch-04b-observation.md){.article-nav-card .article-nav-next rel=next}

</nav>
