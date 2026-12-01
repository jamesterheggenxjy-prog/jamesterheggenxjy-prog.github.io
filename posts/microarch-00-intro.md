---
title: 微架构安全入门
description: 从缓存、取指和执行学起，再沿共享资源与瞬态执行等路线分析微架构安全问题。
date: '2026-11-25'
tags: [微架构安全, 导论, Spectre, Meltdown]
bookTitle: 微架构安全
---

两个线程各自修改不同的计数器，为什么还会等待对方？一条指令最终没有提交，为什么它先前发出的请求仍可能改变缓存？这两个问题都要追踪程序结果之外的硬件状态。前者可以从缓存行和写权限讲起，后者需要理解预测、异常和指令退休。

微架构是指实现指令集的软件可见规则所用的硬件组织。处理器可以保存数据副本、预测后续访存和下一条指令的地址，也可以先执行暂时不必交付结果的操作。这些行为平时用于提高速度。某些内部状态会影响之后的访问时间。当受保护的信息能够改变这些状态时，时间就可能成为分析安全边界的一部分。

## 本书怎样展开

**Spectre** 原始研究的一条路径从错误的控制流预测出发。处理器沿着预测路径执行了一段操作，发现方向不对后丢弃结果。**Meltdown** 原始研究则表明，在论文讨论的受影响处理器上，一次在架构上会被权限拒绝的加载，可能在报告异常前影响后续的内部操作。这两个例子共同引出一个问题：如果相关指令的结果没有正式生效，哪些内部状态还可能使它的影响留到后来？

读者应会基本的十六进制运算，知道寄存器、地址和数组的含义。通读可以按下面的目录顺序。带着具体问题查阅时，可以从三条路线进入。

- **追踪一笔访存。** 从[缓存怎样查找和替换一行](./microarch-01b-cache-mapping.md)找出它所在的组和路。未命中时，用[缓存未命中后如何合并请求](./microarch-01a-mshr.md)追踪下一级的返回，再读[缓存写入与写回](./microarch-01e-cache-stores.md)，看看脏行怎样移交给下一级。
- **解释两个程序同时运行时为什么变慢。** [缓存一致性](./microarch-01f-coherence.md)和[内存控制器](./microarch-06b-memory-queue.md)分别给出缓存行交接和 DRAM 服务顺序的例题。读[计时和计数器](./microarch-04a-measurement.md)时，注意测量窗口覆盖了哪段等待。
- **判断指令为何先执行、后来又撤销。** 从[页表权限](./microarch-02a-translation.md)和[乱序退休](./microarch-03-execution.md)学起，再看[分支预测走错以后怎样恢复](./microarch-03a-fetch-prediction.md)。有了这些先修知识，再读瞬态执行相关内容。

## 目录 {#book-contents}

### 第一章　访存局部性与高速缓存

先沿字节地址算出缓存组、标记和行内偏移，再按访问次序判断哪些块会留到下一次读取。数组扫描先练习数块，矩阵例题再加上组相联的限制。读到两张矩阵时，要把同一循环中所有落到该组的块都计入。

随后跟一笔未命中走到 MSHR，分别追踪读写权限、要取得的旧字节和随后写回的数据。两笔写能否合并，取决于发包前已经覆盖哪些字节，以及其间是否有读请求。学完单核路径，再把同一条行放进两个核的私有缓存，推导失效确认与最新数据的去向，用计数器例题定位伪共享的字段。

章末把问题从一条缓存行扩展到多笔访问。先用标志发布和取指同步的例题判断访问顺序，再沿一次收包分别追踪描述符的发布和 DMA 缓冲区的交接。

- 第一节　[缓存行与局部性](./microarch-01-cache.md)
- 第二节　[缓存怎样查找和替换一行](./microarch-01b-cache-mapping.md)
- 第三节　[矩阵按行读和按列读的缓存开销](./microarch-01d-cache-traversal.md)
- 第四节　[缓存未命中后如何合并请求](./microarch-01a-mshr.md)
- 第五节　[写入缓存后，数据什么时候送到下一级](./microarch-01e-cache-stores.md)
- 第六节　[缓存一致性：两个核怎样读到最新值](./microarch-01f-coherence.md)
- 第七节　[两个线程改不同字段，为什么缓存行还会来回传](./microarch-01g-false-sharing.md)
- 第八节　[内存顺序与取指同步](./microarch-01h-memory-order.md)
- 第九节　[CPU 和设备怎样交接 DMA 缓冲区](./microarch-01i-dma.md)

### 第二章　硬件预取器

先从三次访问算出步长和候选地址，再跟踪候选怎样过页、排队和填充。随后到 RTL 一节，逐拍看缓存接收与拒绝怎样改变暂存槽。

- 第一节　[硬件预取器怎样工作](./microarch-02-prefetch.md)
- 第二节　[预取器和数据缓存怎样握手](./microarch-02d-prefetch-rtl.md)

### 第三章　地址翻译

先用一个地址走完三级页表，再区分 TLB 保存的最终映射和页表遍历缓存保存的中间结果。两个核都用过同一个映射时，沿着页表写入、本地同步和远端确认，判断何时可以回收旧页。

- 第一节　[处理器怎样用页表和 TLB 翻译地址](./microarch-02a-translation.md)
- 第二节　[设备怎样用 IOMMU 翻译 DMA 地址](./microarch-02b-iommu.md)

### 第四章　指令执行与分支预测

先跟踪一条指令从执行到退休，再用存储队列例题，判断两个不同的虚拟地址何时会匹配同一笔存储，以及地址迟到时核心怎样重执行。把视线移到前端后，沿同一次取指学习目标、方向和历史各自怎样参与预测，再用同一个分支例题区分重定向、历史恢复与方向表训练。

- 第一节　[乱序执行怎样按程序顺序退休](./microarch-03-execution.md)
- 第二节　[加载怎样从存储队列拿到数据](./microarch-03d-load-store.md)
- 第三节　[分支预测器怎样决定下一次取指](./microarch-03a-fetch-prediction.md)

### 第五章　计时与证据

让两种访问顺序走同一个求和循环，先分别量程序整体和求和区间，再核对 PMU 记录的事件与实际计数时长。随后从共享缓存行和 TLB 组两种观测对象出发，逐步追踪占用、目标访问、重载与计时，判断每种读数能支持哪一步结论，以及页级活动的时间顺序怎样补足单纯组计数的不足。

- 第一节　[用计时和计数器分析访存](./microarch-04a-measurement.md)
- 第二节　[一次缓存计时能说明什么](./microarch-04b-observation.md)
- 第三节　[TLB 命中与未命中怎样留下访问痕迹](./microarch-04i-tlb-observation.md)

### 第六章　共享资源与隔离

把两个工作负载放在一起，先查它们共用哪些结构。沿末级缓存的数据阵列和探测过滤器，分别判断哪个槽用尽、哪一份私有副本需要撤销。请求继续走到内存控制器时，再判断它是在等入队、等打开行，还是等通道切回读方向。之后从控制组和缓存域查 CAT 掩码，推导新块能填到哪里。最后从两个逻辑 CPU 的运行队列算出同核配对，看看有任务在排队时为何仍可能空闲。

- 第一节　[不同的数据为什么会在末级缓存里互相挤掉](./microarch-06a-shared-cache.md)
- 第二节　[未命中次数相同，为什么内存等待更长](./microarch-06b-memory-queue.md)
- 第三节　[划分末级缓存的路能隔离什么](./microarch-06c-cat.md)
- 第四节　[同核多线程怎样安排任务](./microarch-06d-core-scheduling.md)

### 第七章　DRAM 扰动与硬件错误

先从 DRAM 单元、字线、位线和行缓冲的结构入手，再把 ACT、READ、PRE 与刷新放进同一条命令序列。用一个 bank 的教学模型区分列读和行激活，最后沿缓存、物理地址映射、TRR 与 ECC 逐项检查 Rowhammer 的成立条件和防护边界。

- 第一节　[DRAM 行被反复打开时，邻近数据为何会翻转](./microarch-07a-rowhammer.md)

### 第八章　瞬态执行

先分别读清 Spectre v1 的边界检查和 Meltdown 的权限异常，再沿完整 C 代码逐段追踪训练、瞬态访问、缓存编码和结果恢复。之后再看页表隔离和其他变体，区分漏洞机制、缓解措施与适用范围。

- 第一节　[Spectre v1 中的边界检查为何会被越过](./microarch-04d-spectre-v1.md)
- 第二节　[Spectre v1 源码讲解](./microarch-04g-spectre-v1-source.md)
- 第三节　[Meltdown 中的越权加载如何影响后续指令](./microarch-04e-meltdown.md)
- 第四节　[Meltdown 源码讲解](./microarch-04h-meltdown-source.md)
- 第五节　[进入内核时怎样切换页表](./microarch-04f-page-table-isolation.md)
- 第六节　[Spectre 变体中的分支与访存推测](./microarch-04c-variants.md)

### 第九章　综合分析

最后用同一个实验区分组内替换、观测证据和分配策略。再改变工作集大小，检查隔离生效以后为何仍可能发生未命中。

- 第一节　[怎样判断一项隔离措施是否有效](./microarch-08-conclusion.md)

读到例题时，先按题设复算一次，再对照手册确认哪些条件可以用于具体处理器。更换行长、替换策略或观察条件时，可以用原来的推理方法重新计算。 [微架构安全学习资料](./microarch-05-sources.md)

## 参考文献

- [Spectre 原论文](https://spectreattack.com/spectre.pdf)
- [Meltdown 原论文](https://meltdownattack.com/meltdown.pdf)

<nav class="article-nav" aria-label="系列文章导航">

[<span class="article-nav-text"><small>下一篇</small><strong>缓存行与局部性</strong></span>](./microarch-01-cache.md){.article-nav-card .article-nav-next rel=next}

</nav>
