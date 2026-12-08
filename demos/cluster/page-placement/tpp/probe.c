#define _GNU_SOURCE
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#define PAGE 4096
#define MB (1024*1024)
static void position(const char *tag, unsigned char *p, size_t bytes) {
    int counts[2]={0},unknown=0;
    for(size_t i=0;i<bytes;i+=256*1024) {
        void *ptr=p+i; int node=-1;
        if(syscall(SYS_move_pages,0,1,&ptr,NULL,&node,0)<0){perror("move_pages");exit(2);}
        if(node==0||node==1)counts[node]++;else unknown++;
    }
    printf("%s samples node0=%d node1=%d unknown=%d\n",tag,counts[0],counts[1],unknown);
}
static unsigned char *allocate(size_t bytes) {
    unsigned char *p=mmap(NULL,bytes,PROT_READ|PROT_WRITE,MAP_PRIVATE|MAP_ANONYMOUS,-1,0);
    if(p==MAP_FAILED){perror("mmap");exit(2);}
    madvise(p,bytes,MADV_NOHUGEPAGE);
    for(size_t i=0;i<bytes;i+=PAGE)p[i]=(i/PAGE)%251+1;
    return p;
}
int main(int argc, char **argv){
    if (argc != 2) return 2;
    setbuf(stdout,NULL);
    size_t cold=300*MB,burst=256*MB,hot=32*MB;
    unsigned char *a=allocate(cold);position("cold-initial",a,cold);
    if(strcmp(argv[1], "promotion") != 0 && madvise(a,cold,MADV_COLD)) {perror("MADV_COLD");return 3;}
    if (strcmp(argv[1], "reclaim") == 0) {
        FILE *reclaim=fopen("/sys/fs/cgroup/work/memory.reclaim","w");
        if(!reclaim) {perror("memory.reclaim");return 3;}
        fputs("100663296",reclaim);
        if(fclose(reclaim)) perror("memory.reclaim result");
        position("cold-after-reclaim",a,cold);
        for(size_t i=0;i<cold;i+=PAGE) if(a[i]!=(i/PAGE)%251+1) return 1;
    }
    unsigned char *b=allocate(burst);sleep(2);position("cold-after-burst",a,cold);position("burst",b,burst);
    if(munmap(a,cold)) return 2;
    a=b+burst-hot;
    position("rewarm-before",a,hot);
    for(unsigned r=0;r<100000;r++){
        for(size_t i=0;i<hot;i+=PAGE) ((volatile unsigned char*)a)[i]++;
    }
    position("rewarm-after",a,hot);
    for(size_t i=0;i<burst;i+=PAGE)if(b[i]!=(unsigned char)((i/PAGE)%251+1+(i>=burst-hot?100000:0))) return 1;
    puts("DATA_OK");return 0;
}
