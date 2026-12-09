---
title: 设备怎样用 IOMMU 翻译 DMA 地址
description: 从网卡提交的 DMA 请求出发，逐步检查设备目录、地址翻译、故障记录以及映射撤销。
date: '2026-12-01'
tags: [微架构安全, 地址翻译, IOMMU, DMA]
book: microarch-00-intro
---

网卡要把收到的数据写入内核交给它的缓冲区。请求由设备发出，所以它携带设备身份和 DMA 地址。IOMMU 要根据这些输入找到设备使用的页表，确认该设备能写目标页，再把写请求送往内存。下面沿同一份映射追踪它的建立、失败和撤销。

先修是[页表怎样查到物理页](./microarch-02a-translation.md#sv39-walk)和[网卡收包后 CPU 怎样看到新数据](./microarch-01i-dma.md#coherence-dma)。前者解释怎样读表，后者说明数据副本的交接。这里追踪的是设备请求对应哪一个物理页。

## 设备怎样用 IOMMU 翻译 DMA 地址 {#iommu-device-translation}

网卡发送数据时，驱动把缓冲区地址写进发送描述符，网卡随后自行发出读请求。这种由设备直接访问内存的方式叫 DMA（Direct Memory Access，直接内存访问）。请求到达 I/O 内存管理单元（IOMMU）时，关键输入是**请求来自哪个设备、访问哪个地址、要读还是要写**。IOMMU 先按设备身份选择翻译上下文，再查该上下文的页表。设备在描述符里使用的地址，在本例中称为 IOVA（I/O Virtual Address，I/O 虚拟地址）。

在 Linux 驱动里，`dma_map_single(dev, buf, len, DMA_TO_DEVICE)` 接收 CPU 可用的缓冲区指针 `buf`，返回应交给设备的 DMA 地址。驱动先用 `dma_mapping_error()` 检查结果，再把返回的地址写进设备描述符。CPU 访问缓冲区时沿自己的页表走到物理页，网卡则用描述符中的 DMA 地址走 I/O 翻译，最后两路会合到同一缓冲区。发送场景中的 `DMA_TO_DEVICE` 表示数据从内存传给设备，故设备对缓冲区执行的是读。等设备完成后，驱动才用相同的长度和方向解除映射。这里用 IOMMU 实现 DMA 映射，具体平台也可以采用别的实现。

### 先查设备目录，再沿页表走三层

以 RISC-V IOMMU 规范 `20250620` 为准。题设中，设备发出普通的未翻译读写请求，不带进程号；设备由宿主管理。`ddtp` 寄存器给出设备目录表（DDT）的根页号和层数。设目录只有一层，根页物理基址为 `0x80000000`，使用 32 字节的基础格式。这样一页能放 128 个设备上下文。设备号的低七位选一个槽，未使用的高位须为零。设备 A 的 `device_id = 0x12`，所以设备上下文地址为 `0x80000000 + 0x12 × 32 = 0x80000240`。设备 B 的 `device_id = 0x23`，上下文地址为 `0x80000460`。在此之前，IOMMU 还没有用 IOVA 给页表计算索引。

<figure style="margin:1.2rem 0">
<a href="/microarch/riscv-iommu-base-device-context.svg"><img src="/microarch/riscv-iommu-base-device-context.svg" alt="RISC-V IOMMU 基础设备上下文的四个 64 位字，依次为 tc、iohgatp、ta、fsc" width="1024" height="256" loading="lazy" decoding="async" style="background:#fff"></a>
<figcaption>图 1　RISC-V IOMMU 规范的基础设备上下文。图中每行是一个 64 位字，从上到下对应上下文内的字节偏移 0、8、16、24。点击可查看原尺寸。</figcaption>
</figure>

| 字段 | 这笔请求怎样使用它 |
| --- | --- |
| `tc` | `V` 确认上下文有效。`PDTV=0` 表示第一阶段的配置直接从当前上下文取得。 |
| `iohgatp` | 选择第二阶段翻译方案和根页。题设为 `Bare`，第一阶段的翻译结果直接用作系统物理地址。 |
| `ta` | 保存软件分配的 `PSCID`，标识第一阶段地址空间，也用来限定翻译失效的范围。 |
| `fsc` | 保存第一阶段的分页方案和根页号。题设使用 Sv39。 |

支持多个进程地址空间的设备还可以提供 `process_id`。在启用进程目录表（PDT）的上下文中，先用 `device_id` 查到设备上下文，再按 `process_id` 查进程上下文，由后者提供第一阶段的页表配置。如果设备交给客户机，宿主还可以配置第二阶段。这时第一阶段页表位于客户机物理地址空间，对页表项的读取也经过第二阶段，原理与[虚拟机的两阶段翻译例题](./microarch-02c-guest-translation.md#sv39-two-stage)相同。下面的例题保留两套独立的宿主第一阶段页表，便于直接观察设备身份对结果的影响。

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
    /* The device ID chooses a context and hence the root before any IOVA index is used. */
    static const uint64_t roots[128] = {
        [0x12] = 0x81000000, [0x23] = 0x82000000,
    };
    const uint64_t iova = 0x404035e8;
    uint64_t table = roots[device];
    printf("dev=%02x %s DC=0x%08" PRIx64 " PTE:", device,
           write ? "write" : "read", UINT64_C(0x80000000) + device * 32);

    for (int level = 2; level >= 0; --level) {
        /* The same IOVA produces the same indices for both devices. */
        const uint64_t index = (iova >> (12 + 9 * level)) & 0x1ff;
        const uint64_t pte = read_pte(table + index * 8);
        if (!(pte & V) || ((pte & W) && !(pte & R))) abort();

        const uint64_t page = (pte >> 10) << 12;
        if (pte & (R | X)) {
            if (level != 0) abort();
            /* Hold all other permission conditions fixed and check the bits for this access type. */
        const unsigned required = U | A | (write ? W | D : R);
            if ((pte & required) == required) {
                printf(" -> SPA=0x%08" PRIx64 "\n", page | (iova & 0xfff));
            } else {
                puts(" -> permission denied");
            }
            return;
        }
        /* A non-leaf supplies a new table base, not the buffer address. */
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

::: details 练习｜驱动将 A 的缓冲区改为可写

只修改 A 的叶子，使缓冲区可写，并预置 D 位。B 的上下文与两边的根表保持原样。假定已经完成需要的翻译同步，重新跑 A 的 DMA 写，依次计算它会读哪些表项、把数据写到哪里。

设备目录槽、三级 PTE 地址和叶子的物理页号都没有变化。A 仍读到 0x81002018，只是该项的低位从 0x53 变成 0xd7。W、D 位与原有 V、R、U、A 位一起满足本例的写入检查。把 IOVA 的页内偏移 0x5e8 拼到物理页 0x40123000，得到写入地址 0x401235e8。B 的访问仍由另一套页表决定。
:::

## 一条 DMA 写被拒绝，故障记录里能查到什么 {#iommu-fault-queue}

接着看设备 A 对 `0x404035e8` 的写请求。A 的 `device_id` 为 `0x12`，第一阶段叶子允许读，W 位为 0。IOMMU 因而拒绝这笔写事务。以下假定故障队列已启用，设备上下文允许报告这类故障，I/O 桥也向 IOMMU 提供了完整地址。软件随后可以从故障事件队列 **FQ** 取得一条记录。

### 从队尾更新找到记录，再解释字段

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
    /* Decode the first eight bytes before extracting the bit fields. */
    const uint64_t header = read_le64(record);
    unsigned cause = (unsigned)(header & 0xfffu);
    unsigned pv = (unsigned)((header >> 32) & 1u);
    unsigned ttyp = (unsigned)((header >> 34) & 0x3fu);
    unsigned did = (unsigned)(header >> 40);
    /* The IOVA field starts at byte 16, separately from the descriptor header. */
    printf("DID=0x%x CAUSE=%u TTYP=%u PV=%u IOVA=0x%" PRIx64 "\n",
           did, cause, ttyp, pv, read_le64(record + 16));
    return 0;
}
```

```text
DID=0x12 CAUSE=15 TTYP=3 PV=0 IOVA=0x404035e8
```

### 队列放不下，记录与事务分别怎样处理

四个槽共用一对循环指针，其中一个位置必须留空，以区分满和空。因此最多排三条尚未读取的记录。若新故障出现时尾指针的下一格就是队头，IOMMU 会丢弃这条报告，置 `fqcsr.fqof`。若空间足够、写队列内存时却出现访问故障，会置 `fqcsr.fqmf`。任一错误位保持为 1 时，IOMMU 会丢弃后续故障记录。队列的写入失败和原 DMA 的权限失败发生在两条不同的路径。本例的越权写已经被拒绝，即使记录丢失，也不会由此获准。

::: details 练习｜软件刚读走一条，队列还会漏报吗

设四槽队列已有三条记录，`fqh=0`、`fqt=3`。下一条报告因队列满而丢失。软件随后读走槽 0，将队头推进到 1。若还没清除 `fqof`，再来一条报告会进队列吗？

不会。槽已经有余量，但 `fqof` 仍使故障记录生成停止。软件处理溢出并清除状态后，才有可能收到后续记录。已经丢弃的那条报告不会补回，因此日志中的记录条数也不能直接当作被拒绝的事务总数。
:::

## 撤销映射以后，旧请求何时才算结束 {#iommu-invalidation}

假设 B 发送完毕，系统要撤销 `PSCID=8` 的这个非全局映射，随后把物理页 `0x40567000` 交给另一个用途。页表中的有效位清除以后，下一次重新查表就会失败。但 IOMMU 的地址翻译缓存（IOATC）可能还保留旧的映射和写权限，因此系统还要在 IOMMU 的命令队列（CQ）提交 `IOTINVAL.VMA`。对本例可选 `GV=0`、`PSCV=1`、`AV=1`，范围限定在宿主的 `PSCID=8` 和含 `0x404035e8` 的 I/O 虚拟页。只改叶子项时，设备目录没有变；若修改的是设备上下文本身，则还要考虑面向设备目录缓存的 `IODIR.INVAL_DDT`。CPU 上的 `SFENCE.VMA` 用于 hart 的地址翻译同步，无法完成这里的 IOMMU 命令。

软件写入命令并推进队尾之后，IOMMU 从队头读取命令。**看到队头越过失效命令，只能知道它已被取走。** 软件可以在随后排入 `IOFENCE.C`，等队头越过这个栅栏，确认之前的失效操作已经完成。即使如此，还要确认设备已经结束对缓冲区的访问。`IOFENCE.C` 的 `PR/PW` 所覆盖的是 IOMMU 已处理的读写，到达 IOMMU 之前仍在互连中飞行的请求，需要靠设备的完成协议或相应互连机制处理。页能安全复用，依赖旧访问已经结束和旧翻译已经退出使用这两个条件。DMA 缓冲区的数据缓存可见性则由平台的一致性能力和 DMA API 另行处理。

::: details 练习｜只撤销 B 的映射，A 还能读吗

系统只把 B 的叶子项置为无效，并完成上面限定在 `PSCID=8` 的同步。设备 A 再读 `0x404035e8` 时，从哪个物理地址读？B 再发出同一读请求会怎样？

A 仍读 `0x401235e8`。它的上下文选择另一套页表，`PSCID=7` 也不在这次失效的范围里。B 若再发出同一请求，重新遍历会在 `0x82002018` 发现无效叶子，I/O 事务被终止。仅凭 IOVA 相同，无法知道另外一个设备的映射是否受影响。
:::

### PCIe 设备也缓存了翻译，谁来清除 {#iommu-device-atc}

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
    /* Page reuse requires both translation caches to be clear and old DMA to have drained. */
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

- [RISC-V International IOMMU 规范 v20250620，设备目录、设备上下文与翻译过程](https://docs.riscv.org/reference/iommu/v20250620/iommu_data_structures.html)。本文图 1 为该页图 7 原图，由 RISC-V International 发布，采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。
- [RISC-V International IOMMU 规范 v20250620，命令队列、翻译失效和完成栅栏](https://docs.riscv.org/reference/iommu/v20250620/iommu_in_memory_queues.html)
- RISC-V International IOMMU 规范 v20250620 的故障记录。[FQ 与记录格式](https://docs.riscv.org/reference/iommu/v20250620/iommu_in_memory_queues.html#faultevent-queue-fq) · [故障队列状态寄存器](https://docs.riscv.org/reference/iommu/v20250620/iommu_registers.html#fault-queue-csr-fqcsr)
- [RISC-V International IOMMU 规范 v20250620，设备侧翻译缓存的失效顺序](https://docs.riscv.org/reference/iommu/v20250620/iommu_sw_guidelines.html#device-address-translation-cache-invalidations)
- SoC 示意沿用 RISC-V International IOMMU 规范的图 5。[原图说明](https://docs.riscv.org/reference/iommu/v20250620/iommu_intro.html#placement-and-data-flow) · [CC BY 4.0 许可](https://creativecommons.org/licenses/by/4.0/)
- [Linux 6.12 内核文档，动态 DMA 映射与缓冲区生命周期](https://docs.kernel.org/6.12/core-api/dma-api-howto.html)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>上一篇</small><strong>虚拟机怎样做两阶段地址翻译</strong></span>](./microarch-02c-guest-translation.md){.article-nav-card .article-nav-prev rel=prev}

[<span class="article-nav-text"><small>下一篇</small><strong>乱序执行怎样按程序顺序退休</strong></span>](./microarch-03-execution.md){.article-nav-card .article-nav-next rel=next}

</nav>
