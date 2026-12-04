#define _GNU_SOURCE
#include <sched.h>
#include <stdatomic.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    _Atomic unsigned *counter = mmap(NULL, 4096, PROT_READ|PROT_WRITE, MAP_SHARED|MAP_ANONYMOUS,-1,0);
    if (counter == MAP_FAILED) return 1;
    atomic_init(counter,0);
    for (int n=0; n<2; n++) {
        pid_t child = fork();
        if (child < 0) return 2;
        if (child == 0) {
            int cpu=4*n;
            cpu_set_t mask;
            CPU_ZERO(&mask);
            CPU_SET(cpu,&mask);
            if (sched_setaffinity(0,sizeof(mask),&mask) || sched_getcpu()!=cpu) _exit(3);
            for (int i=0;i<128;i++) atomic_fetch_add(counter,1);
            printf("PILEVISOR_WORKER cpu=%d pid=%d increments=128\n",sched_getcpu(),getpid());
            _exit(0);
        }
    }
    for (int n=0;n<2;n++) {
        int status;
        if (wait(&status)<0 || !WIFEXITED(status) || WEXITSTATUS(status)!=0) return 4;
    }
    printf("PILEVISOR_COUNTER count=%u expected=256 result=%s\n",atomic_load(counter),atomic_load(counter)==256?"PASS":"FAIL");
    return atomic_load(counter)==256 ? 0 : 5;
}
